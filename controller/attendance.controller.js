import mongoose from "mongoose";
import AttendanceModel from "../model/attendance.model.js";
import AttendanceRegularizationModel from "../model/attendanceRegularization.model.js";
import LeaveModel from "../model/leave.model.js";
import ShiftModel from "../model/shift.model.js";
import ShiftRosterModel from "../model/shiftRoster.model.js";
import UserModel from "../model/user.model.js";
import DepartmentModel from "../model/department.model.js";
import DesignationModel from "../model/designation.model.js";
import AttendanceRuleModel from "../model/attendanceRule.model.js";
import { recordAuditLog } from "../utils/auditLogger.js";
import { notifyAdmins, notifyUser } from "../utils/notification.util.js";
import {
  sendCreatedResponse,
  sendSuccessResponse,
  sendErrorResponse,
  sendBadRequestResponse,
  sendNotFoundResponse,
} from "../utils/Response.utils.js";
import {
  syncAttendanceBreakStatus,
  resumeEmployeeTracker,
  pauseEmployeeTracker,
  extractBreaksFromShift,
  sendBreakResumeNotification,
  sendShiftCompleteNotification,
} from "../services/breakTracker.service.js";
import {
  getTodayWorkStatusForEmployee,
  WORK_EDIT_WINDOW_MINUTES,
} from "./workLog.controller.js";

export const parseCalendarDate = (inputDate) => {
  if (!inputDate) {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }

  if (inputDate instanceof Date) {
    if (isNaN(inputDate.getTime())) return null;
    return new Date(inputDate.getFullYear(), inputDate.getMonth(), inputDate.getDate());
  }

  const raw = String(inputDate).trim();
  if (!raw) {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }

  const ymdMatch = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|T|\s)/);
  if (ymdMatch) {
    const year = parseInt(ymdMatch[1], 10);
    const month = parseInt(ymdMatch[2], 10);
    const day = parseInt(ymdMatch[3], 10);
    const d = new Date(year, month - 1, day);
    if (
      d.getFullYear() === year &&
      d.getMonth() === month - 1 &&
      d.getDate() === day
    ) {
      return d;
    }
    return null;
  }

  const dmyMatch = raw.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmyMatch) {
    const day = parseInt(dmyMatch[1], 10);
    const month = parseInt(dmyMatch[2], 10);
    const year = parseInt(dmyMatch[3], 10);
    const d = new Date(year, month - 1, day);
    if (
      d.getFullYear() === year &&
      d.getMonth() === month - 1 &&
      d.getDate() === day
    ) {
      return d;
    }
    return null;
  }

  const fallback = new Date(raw);
  if (isNaN(fallback.getTime())) return null;
  return new Date(fallback.getFullYear(), fallback.getMonth(), fallback.getDate());
};

export const getNormalizedDateString = (inputDate) => {
  const d = parseCalendarDate(inputDate) || new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

export const formatDisplayDate = (inputDate) => {
  const d = parseCalendarDate(inputDate) || new Date();
  const day = String(d.getDate()).padStart(2, "0");
  const monthNames = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  const month = monthNames[d.getMonth()];
  const year = d.getFullYear();
  return `${day} ${month} ${year}`;
};

export const formatTimeDisplay = (date) => {
  if (!date) return "";
  const d = new Date(date);
  let hours = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, "0");
  const ampm = hours >= 12 ? "PM" : "AM";
  hours = hours % 12;
  hours = hours ? hours : 12;
  return `${String(hours).padStart(2, "0")}:${minutes} ${ampm}`;
};

export const parseTimeToMinutes = (timeStr) => {
  if (!timeStr || typeof timeStr !== "string") return 0;
  const clean = timeStr.trim().toUpperCase();

  const is12Hour = clean.includes("AM") || clean.includes("PM");
  if (is12Hour) {
    const isPM = clean.includes("PM");
    const isAM = clean.includes("AM");
    const timeOnly = clean.replace(/AM|PM/g, "").trim();
    const parts = timeOnly.split(":");
    let hours = parseInt(parts[0], 10) || 0;
    const minutes = parseInt(parts[1], 10) || 0;

    if (isPM && hours < 12) hours += 12;
    if (isAM && hours === 12) hours = 0;

    return hours * 60 + minutes;
  }

  const parts = clean.split(":");
  const hours = parseInt(parts[0], 10) || 0;
  const minutes = parseInt(parts[1], 10) || 0;
  return hours * 60 + minutes;
};

export const combineDateAndTime = (dateStr, timeStr) => {
  try {
    const [year, month, day] = dateStr.split("-").map(Number);
    const mins = parseTimeToMinutes(timeStr);
    const hours = Math.floor(mins / 60);
    const minutes = mins % 60;
    return new Date(year, month - 1, day, hours, minutes, 0, 0);
  } catch (e) {
    return new Date();
  }
};

export const calculateOvertimeMinutes = async (totalWorkMinutes, requiredWorkMinutes = 540) => {
  if (!totalWorkMinutes || totalWorkMinutes <= requiredWorkMinutes) {
    return 0;
  }
  const extraMinutes = totalWorkMinutes - requiredWorkMinutes;
  try {
    const rules = await AttendanceRuleModel.findOne().lean();
    if (rules?.overtimeRules?.enableOvertimeTracking === false) {
      return 0;
    }
    const minThreshold = rules?.overtimeRules?.minimumMinutesForOvertime ?? 30;
    if (extraMinutes < minThreshold) {
      return 0;
    }
  } catch (err) {
    console.error("Error reading overtime rules:", err.message);
  }
  return extraMinutes;
};

export const evaluateShiftTiming = (shiftStartTime, shiftEndTime, checkTime = new Date(), earlyBufferMinutes = 30) => {
  if (!shiftStartTime || !shiftEndTime) {
    return { isShiftActive: true, isShiftEnded: false, isShiftNotStarted: false };
  }

  const startM = parseTimeToMinutes(shiftStartTime);
  const endM = parseTimeToMinutes(shiftEndTime);
  const curM = checkTime.getHours() * 60 + checkTime.getMinutes();

  if (startM < endM) {
    if (curM > endM) {
      return { isShiftActive: false, isShiftEnded: true, isShiftNotStarted: false };
    }
    if (curM < startM - earlyBufferMinutes) {
      return { isShiftActive: false, isShiftEnded: false, isShiftNotStarted: true };
    }
    return { isShiftActive: true, isShiftEnded: false, isShiftNotStarted: false };
  } else {
    const earlyAllowedM = startM - earlyBufferMinutes;
    const isDuringShift = (curM >= earlyAllowedM) || (curM <= endM);

    if (isDuringShift) {
      return { isShiftActive: true, isShiftEnded: false, isShiftNotStarted: false };
    }

    const gap = earlyAllowedM - endM;
    const midpoint = Math.floor(endM + gap / 2);

    if (curM > endM && curM < midpoint) {
      return { isShiftActive: false, isShiftEnded: true, isShiftNotStarted: false };
    } else {
      return { isShiftActive: false, isShiftEnded: false, isShiftNotStarted: true };
    }
  }
};

export const getLogicalShiftDate = (shiftStartTime, shiftEndTime, checkTime = new Date()) => {
  const todayStr = getNormalizedDateString(checkTime);
  if (!shiftStartTime || !shiftEndTime) return todayStr;

  const startM = parseTimeToMinutes(shiftStartTime);
  const endM = parseTimeToMinutes(shiftEndTime);
  const curM = checkTime.getHours() * 60 + checkTime.getMinutes();

  if (startM > endM && curM <= endM) {
    const yesterday = new Date(checkTime);
    yesterday.setDate(yesterday.getDate() - 1);
    return getNormalizedDateString(yesterday);
  }

  return todayStr;
};

export const isAfterShiftEndTime = (shiftStartTime, shiftEndTime, checkTime = new Date()) => {
  const result = evaluateShiftTiming(shiftStartTime, shiftEndTime, checkTime);
  return result.isShiftEnded;
};

export const checkIsLate = (shiftStartTime, checkTime = new Date()) => {
  if (!shiftStartTime) return false;
  const startM = parseTimeToMinutes(shiftStartTime);
  const curM = checkTime.getHours() * 60 + checkTime.getMinutes();

  if (startM < 720) {
    return curM > startM;
  } else {
    if (curM < 720) return true;
    return curM > startM;
  }
};

export const buildActivityTimeline = (attendance) => {
  const timeline = [];
  if (!attendance) return timeline;

  if (attendance.checkInTime) {
    timeline.push({
      id: "punch-checkin",
      type: "check_in",
      title: "Clock In (Arrival)",
      time: attendance.checkInDisplay || formatTimeDisplay(attendance.checkInTime),
      timestamp: attendance.checkInTime,
      isRegularized: Boolean(attendance.isCheckInRegularized),
    });
  }

  if (Array.isArray(attendance.breaks)) {
    attendance.breaks.forEach((b, idx) => {
      if (b.startTime) {
        timeline.push({
          id: `break-start-${idx}`,
          type: "break_start",
          title: `${b.type || "Break"} Out`,
          time: b.startTimeDisplay || formatTimeDisplay(b.startTime),
          timestamp: b.startTime,
        });
      }
      if (b.endTime) {
        timeline.push({
          id: `break-end-${idx}`,
          type: "break_end",
          title: `${b.type || "Break"} In`,
          time: b.endTimeDisplay || formatTimeDisplay(b.endTime),
          timestamp: b.endTime,
        });
      }
    });
  }

  if (attendance.checkOutTime) {
    timeline.push({
      id: "punch-checkout",
      type: "check_out",
      title: "Clock Out (Departure)",
      time: attendance.checkOutDisplay || formatTimeDisplay(attendance.checkOutTime),
      timestamp: attendance.checkOutTime,
      isRegularized: Boolean(attendance.isCheckOutRegularized),
    });
  }

  timeline.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
  return timeline;
};

export class AttendanceController {
  static async checkIn(req, res) {
    try {
      const employeeId = req.user?._id;
      const isAdmin = req.user?.role === "admin";
      if (!employeeId) {
        return sendBadRequestResponse(res, "Authentication required");
      }

      const todayDate = getNormalizedDateString();
      const formattedToday = formatDisplayDate();
      let now = new Date();
      if (req.body?.checkInTime || req.body?.time) {
        now = combineDateAndTime(todayDate, req.body.checkInTime || req.body.time);
      }
      const checkInDisplay = formatTimeDisplay(now);

      let activeShift = null;
      let shiftStartTime = null;
      let shiftEndTime = null;
      let shiftId = null;
      let isLate = false;
      let requiredWorkMinutes = 540;

      if (isAdmin) {
        requiredWorkMinutes = 0;
      } else {
        const requestedShiftId = req.body?.shiftId || req.body?.shift || null;
        if (requestedShiftId) {
          if (!mongoose.Types.ObjectId.isValid(requestedShiftId)) {
            return sendBadRequestResponse(res, "Invalid shiftId provided");
          }
          const foundShift = await ShiftModel.findById(requestedShiftId);
          if (!foundShift) {
            return res.status(404).json({ success: false, message: "Specified shift not found" });
          }
          activeShift = foundShift;
        }

        if (!activeShift) {
          const user = await UserModel.findById(employeeId)
            .populate("shift")
            .populate("shiftAndSchedule.shift");
          activeShift = user?.shift || user?.shiftAndSchedule?.shift || null;
        }

        if (!activeShift) {
          const dayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
          const dayOfWeek = dayNames[now.getDay()];
          const roster = await ShiftRosterModel.findOne({
            employee: employeeId,
            weekStartDate: { $lte: todayDate },
            weekEndDate: { $gte: todayDate },
          }).populate(`schedule.${dayOfWeek}.shift`);

          if (roster?.schedule?.[dayOfWeek]?.shift) {
            activeShift = roster.schedule[dayOfWeek].shift;
          }
        }

        if (!activeShift) {
          activeShift =
            (await ShiftModel.findOne({ isDefault: true, status: "Active" })) ||
            (await ShiftModel.findOne({ status: "Active" }));
        }

        if (activeShift) {
          shiftStartTime = activeShift.startTime || "09:00 AM";
          shiftEndTime = activeShift.endTime || "06:00 PM";
          shiftId = activeShift._id;

          if (activeShift.durationHours) {
            requiredWorkMinutes = Math.round(activeShift.durationHours * 60);
          } else if (activeShift.startTime && activeShift.endTime) {
            const sMin = parseTimeToMinutes(activeShift.startTime);
            const eMin = parseTimeToMinutes(activeShift.endTime);
            let diff = eMin - sMin;
            if (diff <= 0) diff += 1440;
            requiredWorkMinutes = diff;
          }
        } else {
          shiftStartTime = "09:00 AM";
          shiftEndTime = "06:00 PM";
        }
      }

      const targetDate = isAdmin
        ? todayDate
        : getLogicalShiftDate(shiftStartTime, shiftEndTime, now);

      let attendance = await AttendanceModel.findOne({
        employee: employeeId,
        date: targetDate,
      });

      if (attendance && attendance.checkInTime) {
        return res.status(400).json({
          success: false,
          message: `Already checked in for ${targetDate === todayDate ? "today" : "shift date (" + targetDate + ")"} at ${attendance.checkInDisplay}`,
          result: attendance,
        });
      }

      if (!isAdmin) {
        const timingStatus = evaluateShiftTiming(shiftStartTime, shiftEndTime, now);

        if (timingStatus.isShiftEnded) {
          const pendingRegularization = await AttendanceRegularizationModel.findOne({
            employee: employeeId,
            date: targetDate,
            correctionType: "Missed Check-In",
            status: "Pending",
          });

          if (pendingRegularization) {
            return res.status(400).json({
              success: false,
              canCheckIn: false,
              isShiftEnded: true,
              isPendingApproval: true,
              canRegularize: false,
              message: `Shift has already ended! Your shift was from ${shiftStartTime} to ${shiftEndTime}. Your 'Missed Check-In' regularization request is currently PENDING approval from Admin.`,
              shiftStartTime,
              shiftEndTime,
              attemptedCheckInTime: checkInDisplay,
              pendingRequest: pendingRegularization,
            });
          }

          return res.status(400).json({
            success: false,
            canCheckIn: false,
            isShiftEnded: true,
            isPendingApproval: false,
            canRegularize: true,
            message: `Shift has already ended! Your shift was from ${shiftStartTime} to ${shiftEndTime}. You cannot check in after your shift end time (${shiftEndTime}). If you worked today, please submit an Attendance Regularization request for 'Missed Check-In' for Admin approval.`,
            shiftStartTime,
            shiftEndTime,
            attemptedCheckInTime: checkInDisplay,
          });
        }

        if (timingStatus.isShiftNotStarted) {
          return res.status(400).json({
            success: false,
            canCheckIn: false,
            isShiftEnded: false,
            isShiftNotStarted: true,
            message: `Shift has not started yet! Your shift is from ${shiftStartTime} to ${shiftEndTime}. You can check in during your shift hours.`,
            shiftStartTime,
            shiftEndTime,
            attemptedCheckInTime: checkInDisplay,
          });
        }

        isLate = checkIsLate(shiftStartTime, now);
      }

      const initialStatus = isAdmin ? "Present" : isLate ? "Late" : "Present";
      const earliestAllowedCheckOut = isAdmin
        ? null
        : new Date(now.getTime() + requiredWorkMinutes * 60 * 1000);
      const earliestAllowedCheckOutDisplay = isAdmin
        ? null
        : formatTimeDisplay(earliestAllowedCheckOut);

      const targetFormattedDate =
        targetDate === todayDate ? formattedToday : formatDisplayDate(new Date(targetDate));

      const breaksList = isAdmin ? [] : extractBreaksFromShift(activeShift);

      if (!attendance) {
        attendance = new AttendanceModel({
          employee: employeeId,
          date: targetDate,
          formattedDate: targetFormattedDate,
          shift: isAdmin ? null : shiftId,
          checkInTime: now,
          checkInDisplay,
          status: initialStatus,
          requiredWorkMinutes: isAdmin ? 0 : requiredWorkMinutes,
          earliestAllowedCheckOut,
          earliestAllowedCheckOutDisplay,
          originalEarliestAllowedCheckOut: earliestAllowedCheckOut,
          originalEarliestAllowedCheckOutDisplay: earliestAllowedCheckOutDisplay,
          totalBreakLateMinutes: 0,
          trackerStatus: "RUNNING",
          trackerLastStartedAt: now,
          breaks: breaksList,
          notes: isAdmin
            ? "Admin check-in"
            : isLate
              ? "Late check-in"
              : "On-time check-in",
        });
      } else {
        attendance.checkInTime = now;
        attendance.checkInDisplay = checkInDisplay;
        attendance.status = initialStatus;
        attendance.requiredWorkMinutes = isAdmin ? 0 : requiredWorkMinutes;
        attendance.earliestAllowedCheckOut = earliestAllowedCheckOut;
        attendance.earliestAllowedCheckOutDisplay = earliestAllowedCheckOutDisplay;
        if (!attendance.originalEarliestAllowedCheckOut) {
          attendance.originalEarliestAllowedCheckOut = earliestAllowedCheckOut;
          attendance.originalEarliestAllowedCheckOutDisplay = earliestAllowedCheckOutDisplay;
        }
        attendance.totalBreakLateMinutes = 0;
        attendance.trackerStatus = "RUNNING";
        attendance.trackerLastStartedAt = now;
        attendance.shift = isAdmin ? null : shiftId;
        if (!attendance.breaks || attendance.breaks.length === 0) {
          attendance.breaks = breaksList;
        }
      }

      if (!isAdmin) {
        syncAttendanceBreakStatus(attendance, activeShift, now);
      }

      await attendance.save();

      if (!isAdmin && isLate) {
        const empName =
          req.user?.name ||
          `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() ||
          "Employee";
        await notifyAdmins({
          title: "Late Arrival Alert",
          message: `${empName} checked in late today at ${checkInDisplay} (Shift: ${shiftStartTime} - ${shiftEndTime}).`,
          category: "Attendance",
          type: "LATE_CHECK_IN",
          sender: employeeId,
          senderName: empName,
          senderAvatar: req.user?.avatarUrl || null,
          referenceId: attendance._id,
          referenceModel: "Attendance",
        }).catch(() => { });
      }

      return sendSuccessResponse(res, `Check-in successful at ${checkInDisplay}`, {
        ...attendance.toObject(),
        isLate: isAdmin ? false : isLate,
        isAdmin,
        shift: isAdmin ? null : attendance.shift,
        shiftStartTime: isAdmin ? null : shiftStartTime,
        shiftEndTime: isAdmin ? null : shiftEndTime,
        requiredWorkHours: isAdmin ? "Flexible" : `${Math.round(requiredWorkMinutes / 60)} Hours`,
        earliestAllowedCheckOut: isAdmin ? null : attendance.earliestAllowedCheckOutDisplay || earliestAllowedCheckOutDisplay,
        originalEarliestAllowedCheckOut: isAdmin ? null : attendance.originalEarliestAllowedCheckOutDisplay || earliestAllowedCheckOutDisplay,
        trackerStatus: attendance.trackerStatus,
        activeBreak: attendance.activeBreak,
        breaks: attendance.breaks,
      });
    } catch (error) {
      console.error("Check-In Error:", error);
      return sendErrorResponse(res, 500, "Failed to record check-in", error);
    }
  }

  static async checkOut(req, res) {
    try {
      const employeeId = req.user?._id;
      const isAdmin = req.user?.role === "admin";
      if (!employeeId) {
        return sendBadRequestResponse(res, "Authentication required");
      }

      const todayDate = getNormalizedDateString();
      let now = new Date();
      if (req.body?.checkOutTime || req.body?.time) {
        now = combineDateAndTime(todayDate, req.body.checkOutTime || req.body.time);
      }
      const checkOutDisplay = formatTimeDisplay(now);

      let activeShift = null;
      if (!isAdmin) {
        const user = await UserModel.findById(employeeId).populate("shift").populate("shiftAndSchedule.shift");
        activeShift = user?.shift || user?.shiftAndSchedule?.shift || null;
        if (!activeShift) {
          activeShift =
            (await ShiftModel.findOne({ isDefault: true, status: "Active" })) ||
            (await ShiftModel.findOne({ status: "Active" }));
        }
      }

      const shiftStartTime = activeShift?.startTime || "09:00 AM";
      const shiftEndTime = activeShift?.endTime || "06:00 PM";
      const targetDate = isAdmin ? todayDate : getLogicalShiftDate(shiftStartTime, shiftEndTime, now);

      let attendance = await AttendanceModel.findOne({
        employee: employeeId,
        date: targetDate,
      });

      if (!attendance || !attendance.checkInTime) {
        const pendingRegularization = await AttendanceRegularizationModel.findOne({
          employee: employeeId,
          date: targetDate,
          correctionType: "Missed Check-In",
          status: "Pending",
        });

        if (pendingRegularization) {
          return res.status(400).json({
            success: false,
            canCheckOut: false,
            isPendingApproval: true,
            canRegularize: false,
            message:
              "You did not check in today. Your 'Missed Check-In' regularization request is currently Pending admin approval. You can only check out after Admin approves your request.",
            pendingRequest: pendingRegularization,
          });
        }

        return res.status(400).json({
          success: false,
          canCheckOut: false,
          isPendingApproval: false,
          canRegularize: true,
          message:
            "Check-in not found for today! You cannot check out without check-in. Please submit an Attendance Regularization request for 'Missed Check-In'. Once Admin approves, you can check out.",
        });
      }

      if (attendance.checkOutTime) {
        return res.status(400).json({
          success: false,
          message: `Already checked out for today at ${attendance.checkOutDisplay}`,
          result: attendance,
        });
      }

      if (!isAdmin && activeShift) {
        syncAttendanceBreakStatus(attendance, activeShift, now);
      }

      const checkInDate = new Date(attendance.checkInTime);
      const diffMs = now.getTime() - checkInDate.getTime();
      const elapsedMinutes = Math.max(0, Math.floor(diffMs / (1000 * 60)));
      const requiredMinutes = attendance.requiredWorkMinutes || 540;
      const earliestCheckoutDate =
        attendance.earliestAllowedCheckOut ||
        new Date(checkInDate.getTime() + requiredMinutes * 60 * 1000);
      const earliestCheckoutDisplay =
        attendance.earliestAllowedCheckOutDisplay || formatTimeDisplay(earliestCheckoutDate);

      const shiftTimingAtCheckout = evaluateShiftTiming(shiftStartTime, shiftEndTime, now);
      const isHoursCompleted =
        isAdmin ||
        now.getTime() >= earliestCheckoutDate.getTime() ||
        shiftTimingAtCheckout.isShiftEnded ||
        attendance.trackerStatus === "STOPPED";

      const approvedLeave = await LeaveModel.findOne({
        employee: employeeId,
        fromDate: { $lte: targetDate },
        toDate: { $gte: targetDate },
        status: "Approved",
      });

      const approvedEarlyOut = await AttendanceRegularizationModel.findOne({
        employee: employeeId,
        date: targetDate,
        correctionType: {
          $in: ["Early Out Regularization", "Leave", "Half Day Leave", "Early Departure"],
        },
        status: "Approved",
      });

      const approvedEarlyOutTime =
        attendance.approvedEarlyOutTime ||
        approvedEarlyOut?.requestedTimestamp ||
        (approvedLeave ? "Approved Leave" : null);

      const isEarlyDepartureApproved = Boolean(
        attendance.isEarlyOutApproved || approvedEarlyOut || approvedLeave
      );

      if (!isHoursCompleted && !isEarlyDepartureApproved) {
        const pendingLeave = await LeaveModel.findOne({
          employee: employeeId,
          fromDate: { $lte: targetDate },
          toDate: { $gte: targetDate },
          status: "Pending",
        });

        const pendingEarlyOut = await AttendanceRegularizationModel.findOne({
          employee: employeeId,
          date: targetDate,
          correctionType: {
            $in: ["Early Out Regularization", "Leave", "Half Day Leave", "Early Departure"],
          },
          status: "Pending",
        });

        const remainingMs = Math.max(0, earliestCheckoutDate.getTime() - now.getTime());
        const remainingMins = Math.ceil(remainingMs / (1000 * 60));
        const remH = Math.floor(remainingMins / 60);
        const remM = remainingMins % 60;
        const remainingDisplay = `${remH}h ${String(remM).padStart(2, "0")}m remaining`;

        const latePenaltyText =
          (attendance.totalBreakLateMinutes || 0) > 0
            ? ` (includes ${attendance.totalBreakLateMinutes} minute(s) added to shift end due to late restart after break)`
            : "";

        if (pendingLeave || pendingEarlyOut) {
          const pendingItem = pendingLeave || pendingEarlyOut;
          const pendingDescription = pendingLeave
            ? `Your leave request (${pendingLeave.leaveTypeName}) for today is currently PENDING approval from Admin.`
            : `Your 'Early Out Regularization' request is currently PENDING approval from Admin.`;

          return res.status(400).json({
            success: false,
            canCheckOut: false,
            isEarlyCheckOut: true,
            isPendingApproval: true,
            canRegularize: false,
            message: `You cannot check out yet! You must complete your shift hours. You checked in at ${attendance.checkInDisplay}, so your earliest checkout time is ${earliestCheckoutDisplay}${latePenaltyText}. ${pendingDescription} You can only check out once Admin approves your request.`,
            checkInTime: attendance.checkInDisplay,
            earliestAllowedCheckOut: earliestCheckoutDisplay,
            totalBreakLateMinutes: attendance.totalBreakLateMinutes || 0,
            remainingMinutes: remainingMins,
            remainingTimeDisplay: remainingDisplay,
            pendingRequest: pendingItem,
          });
        }

        return res.status(400).json({
          success: false,
          canCheckOut: false,
          isEarlyCheckOut: true,
          isPendingApproval: false,
          canRegularize: true,
          message: `You cannot check out yet! You must complete your compulsory shift hours (${Math.round(requiredMinutes / 60)} Hours). You checked in at ${attendance.checkInDisplay}, so you can check out at or after ${earliestCheckoutDisplay}${latePenaltyText}. If you need to leave early, please apply for a leave for today and get it approved by Admin. Once Admin approves, you will be allowed to check out.`,
          checkInTime: attendance.checkInDisplay,
          earliestAllowedCheckOut: earliestCheckoutDisplay,
          totalBreakLateMinutes: attendance.totalBreakLateMinutes || 0,
          remainingMinutes: remainingMins,
          remainingTimeDisplay: remainingDisplay,
        });
      }

      if (Array.isArray(attendance.breaks)) {
        for (const brk of attendance.breaks) {
          if (brk.status === "Active" || brk.status === "Pending Resume") {
            brk.status = "Completed";
            brk.resumedAt = brk.resumedAt || now;
            brk.resumedAtDisplay = brk.resumedAtDisplay || checkOutDisplay;
          }
        }
      }
      if (attendance.activePause) {
        const pauseStart = attendance.activePause?.pausedAt ? new Date(attendance.activePause.pausedAt) : null;
        if (pauseStart) {
          const pauseMins = Math.max(0, Math.floor((now.getTime() - pauseStart.getTime()) / 60000));
          attendance.totalManualPauseMinutes = (attendance.totalManualPauseMinutes || 0) + pauseMins;
        }
        const openPause = attendance.manualPauses?.slice().reverse().find((p) => !p.resumedAt);
        if (openPause) {
          openPause.resumedAt = now;
          openPause.resumedAtDisplay = checkOutDisplay;
        }
        attendance.activePause = null;
      }

      syncAttendanceBreakStatus(attendance, activeShift, now);

      attendance.checkOutTime = now;
      attendance.checkOutDisplay = checkOutDisplay;
      attendance.trackerStatus = "COMPLETED";
      attendance.activeBreak = null;
      if (!attendance.totalWorkMinutes) {
        attendance.totalWorkMinutes = elapsedMinutes;
      }
      const hours = Math.floor(attendance.totalWorkMinutes / 60);
      const mins = attendance.totalWorkMinutes % 60;
      attendance.totalWorkHoursDisplay = `${hours}h ${String(mins).padStart(2, "0")}m`;

      const reqMins =
        attendance.requiredWorkMinutes ||
        (activeShift?.durationHours ? activeShift.durationHours * 60 : 540);
      attendance.overtimeMinutes = await calculateOvertimeMinutes(
        attendance.totalWorkMinutes || elapsedMinutes,
        reqMins
      );

      if (isEarlyDepartureApproved) {
        attendance.isEarlyOutApproved = true;
        if (approvedLeave) {
          attendance.leaveRecord = approvedLeave._id;
          if (approvedLeave.isHalfDay) {
            attendance.status = "Half Day";
          }
        } else if (elapsedMinutes < requiredMinutes) {
          attendance.status = "Half Day";
        }
        const noteReason =
          approvedLeave?.reason ||
          approvedEarlyOut?.reason ||
          attendance.approvedEarlyOutTime ||
          "Authorized early departure / approved leave";
        attendance.notes = attendance.notes
          ? `${attendance.notes} | Leave approved by Admin: ${noteReason}`
          : `Leave approved by Admin: ${noteReason}`;
      }

      await attendance.save();

      sendShiftCompleteNotification(attendance.employee, checkOutDisplay, attendance._id).catch(() => { });

      const dailyWorkStatus = await getTodayWorkStatusForEmployee(
        employeeId,
        targetDate,
        attendance,
        now
      );

      return sendSuccessResponse(res, `Check-out successful at ${checkOutDisplay}`, {
        ...attendance.toObject(),
        totalWorkHours: attendance.totalWorkHoursDisplay,
        totalBreakLateMinutes: attendance.totalBreakLateMinutes || 0,
        isEarlyCheckout: !isHoursCompleted && isEarlyDepartureApproved,
        showWorkPrompt: dailyWorkStatus.isWindowOpen,
        workEditDeadlineMinutes: WORK_EDIT_WINDOW_MINUTES,
        workWindowExpiresAt: dailyWorkStatus.windowExpiresAt,
        dailyWorkStatus,
      });
    } catch (error) {
      console.error("Check-Out Error:", error);
      return sendErrorResponse(res, 500, "Failed to record check-out", error);
    }
  }

  static async getTodayAttendanceStatus(req, res) {
    try {
      const employeeId = req.user?._id;
      const isAdmin = req.user?.role === "admin";
      const todayDate = getNormalizedDateString();
      const formattedToday = formatDisplayDate();

      if (isAdmin) {
        let attendance = await AttendanceModel.findOne({ employee: employeeId, date: todayDate });
        const hasCheckedIn = Boolean(attendance && attendance.checkInTime);
        const hasCheckedOut = Boolean(attendance && attendance.checkOutTime);
        let elapsedMinutes = 0;
        if (hasCheckedIn) {
          const checkInDate = new Date(attendance.checkInTime);
          const now = new Date();
          elapsedMinutes = Math.max(0, Math.floor((now.getTime() - checkInDate.getTime()) / (1000 * 60)));
        }

        const timeline = buildActivityTimeline(attendance);

        return sendSuccessResponse(res, "Today's attendance status retrieved", {
          date: todayDate,
          formattedDate: formattedToday,
          hasCheckedIn,
          canCheckIn: !hasCheckedIn,
          isShiftEnded: false,
          isShiftNotStarted: false,
          shiftStartTime: null,
          shiftEndTime: null,
          checkInTime: attendance?.checkInDisplay || null,
          isCheckInRegularized: attendance?.isCheckInRegularized || false,
          hasCheckedOut,
          checkOutTime: attendance?.checkOutDisplay || null,
          isCheckOutRegularized: attendance?.isCheckOutRegularized || false,
          totalWorkHours: attendance?.totalWorkHoursDisplay || "0h 00m",
          status: attendance?.status || (hasCheckedIn ? "Present" : "Not Checked In"),
          requiredWorkHours: "Flexible",
          earliestAllowedCheckOut: null,
          elapsedMinutes,
          remainingMinutes: 0,
          remainingTimeDisplay: "Completed",
          isHoursCompleted: true,
          isEarlyOutApproved: false,
          approvedEarlyOutTime: null,
          canCheckOut: hasCheckedIn && !hasCheckedOut,
          isPendingRegularization: false,
          pendingRegularization: null,
          isPendingEarlyOut: false,
          pendingEarlyOutRequest: null,
          approvedLeave: null,
          isPendingLeave: false,
          pendingLeaveRequest: null,
          assignedShift: null,
          shiftCard: {
            shiftName: "Flexible Admin Shift",
            shiftTiming: "Flexible Hours",
            location: "Company Office",
          },
          punchCard: {
            status: hasCheckedOut ? "Checked Out" : hasCheckedIn ? "Checked In" : "Not Yet Checked In",
            subtitle: hasCheckedOut
              ? `Recorded departure at ${attendance?.checkOutDisplay || ""}`
              : hasCheckedIn
                ? `Checked in at ${attendance?.checkInDisplay || ""}`
                : "Tap below to record your arrival.",
            buttonText: hasCheckedOut
              ? "Shift Completed"
              : hasCheckedIn
                ? "Clock Out (Check-Out)"
                : "Clock In (Check-In)",
            buttonAction: hasCheckedOut ? "NONE" : hasCheckedIn ? "CLOCK_OUT" : "CLOCK_IN",
            isEnabled: !hasCheckedOut,
          },
          activityTimeline: timeline,
          timelineEmptyMessage: "No punches recorded yet today.",
        });
      }

      let targetShift = null;
      if (req.query?.shiftId && mongoose.Types.ObjectId.isValid(req.query.shiftId)) {
        targetShift = await ShiftModel.findById(req.query.shiftId);
      }

      const user = await UserModel.findById(employeeId)
        .populate("shift")
        .populate("shiftAndSchedule.shift");

      if (!targetShift) {
        targetShift = user?.shift || user?.shiftAndSchedule?.shift || null;
      }
      if (!targetShift) {
        targetShift =
          (await ShiftModel.findOne({ isDefault: true, status: "Active" })) ||
          (await ShiftModel.findOne({ status: "Active" }));
      }

      const shiftStartTime = targetShift?.startTime || "09:00 AM";
      const shiftEndTime = targetShift?.endTime || "06:00 PM";
      const now = new Date();
      const targetDate = getLogicalShiftDate(shiftStartTime, shiftEndTime, now);

      let attendance = await AttendanceModel.findOne({ employee: employeeId, date: targetDate });

      const [
        pendingRegularization,
        pendingEarlyOut,
        approvedEarlyOut,
        approvedLeave,
        pendingLeave,
      ] = await Promise.all([
        AttendanceRegularizationModel.findOne({
          employee: employeeId,
          date: targetDate,
          correctionType: "Missed Check-In",
          status: "Pending",
        }),
        AttendanceRegularizationModel.findOne({
          employee: employeeId,
          date: targetDate,
          correctionType: {
            $in: ["Early Out Regularization", "Leave", "Half Day Leave", "Early Departure"],
          },
          status: "Pending",
        }),
        AttendanceRegularizationModel.findOne({
          employee: employeeId,
          date: targetDate,
          correctionType: {
            $in: ["Early Out Regularization", "Leave", "Half Day Leave", "Early Departure"],
          },
          status: "Approved",
        }),
        LeaveModel.findOne({
          employee: employeeId,
          fromDate: { $lte: targetDate },
          toDate: { $gte: targetDate },
          status: "Approved",
        }),
        LeaveModel.findOne({
          employee: employeeId,
          fromDate: { $lte: targetDate },
          toDate: { $gte: targetDate },
          status: "Pending",
        }),
      ]);

      const hasCheckedIn = Boolean(attendance && attendance.checkInTime);
      const hasCheckedOut = Boolean(attendance && attendance.checkOutTime);

      if (hasCheckedIn && !hasCheckedOut && attendance) {
        const {
          modified,
          shouldNotifyResume,
          breakToNotify,
          shouldNotifyShiftComplete,
          shiftEndTime: resolvedShiftEnd,
        } = syncAttendanceBreakStatus(attendance, targetShift, new Date());
        if (modified) {
          await attendance.save();
          if (shouldNotifyResume && breakToNotify) {
            sendBreakResumeNotification(attendance.employee, breakToNotify, attendance._id).catch(() => { });
          }
          if (shouldNotifyShiftComplete) {
            sendShiftCompleteNotification(attendance.employee, resolvedShiftEnd, attendance._id).catch(() => { });
          }
        }
      }

      const requiredWorkMinutes =
        attendance?.requiredWorkMinutes ||
        (targetShift?.durationHours ? targetShift.durationHours * 60 : 540);
      let earliestCheckoutDisplay = attendance?.earliestAllowedCheckOutDisplay || null;
      let elapsedMinutes = 0;
      let remainingMinutes = 0;
      let remainingTimeDisplay = "0h 00m";
      let isHoursCompleted = false;

      if (hasCheckedIn) {
        const checkInDate = new Date(attendance.checkInTime);
        const now = new Date();
        elapsedMinutes = Math.max(0, Math.floor((now.getTime() - checkInDate.getTime()) / (1000 * 60)));

        if (!earliestCheckoutDisplay) {
          const earliestDate = new Date(checkInDate.getTime() + requiredWorkMinutes * 60 * 1000);
          earliestCheckoutDisplay = formatTimeDisplay(earliestDate);
        }

        const effectiveEarliestCheckout = attendance.earliestAllowedCheckOut || new Date(checkInDate.getTime() + requiredWorkMinutes * 60000);
        isHoursCompleted = now.getTime() >= effectiveEarliestCheckout.getTime();
        const remainingMs = Math.max(0, effectiveEarliestCheckout.getTime() - now.getTime());
        remainingMinutes = Math.ceil(remainingMs / (1000 * 60));
        const remH = Math.floor(remainingMinutes / 60);
        const remM = remainingMinutes % 60;
        remainingTimeDisplay = isHoursCompleted ? "Completed" : `${remH}h ${String(remM).padStart(2, "0")}m remaining`;
      } else {
        remainingMinutes = requiredWorkMinutes;
        const remH = Math.floor(remainingMinutes / 60);
        const remM = remainingMinutes % 60;
        remainingTimeDisplay = `${remH}h ${String(remM).padStart(2, "0")}m remaining`;
      }

      const isEarlyOutApproved = Boolean(
        attendance?.isEarlyOutApproved || approvedEarlyOut || approvedLeave
      );
      const approvedEarlyOutTime =
        attendance?.approvedEarlyOutTime ||
        approvedEarlyOut?.requestedTimestamp ||
        (approvedLeave ? "Approved Leave" : null);

      const shiftTimingStatus = evaluateShiftTiming(shiftStartTime, shiftEndTime, new Date());
      const isShiftEnded =
        shiftTimingStatus.isShiftEnded ||
        Boolean(hasCheckedIn && attendance?.trackerStatus === "STOPPED");
      const isShiftNotStarted = !hasCheckedIn && shiftTimingStatus.isShiftNotStarted;
      const canCheckIn = !hasCheckedIn && shiftTimingStatus.isShiftActive;

      let canCheckOut = false;
      if (hasCheckedIn && !hasCheckedOut) {
        if (isHoursCompleted || isEarlyOutApproved || isShiftEnded) {
          canCheckOut = true;
        }
      }

      const canStartTracker = Boolean(
        hasCheckedIn &&
        !hasCheckedOut &&
        !isShiftEnded &&
        (attendance?.trackerStatus === "BREAK_ENDED_PENDING_START" ||
          attendance?.trackerStatus === "ON_BREAK" ||
          attendance?.trackerStatus === "PAUSED")
      );

      const canPauseTracker = Boolean(
        hasCheckedIn &&
        !hasCheckedOut &&
        !isShiftEnded &&
        attendance?.trackerStatus === "RUNNING"
      );

      const breakPenaltyDisplay =
        (attendance?.totalBreakLateMinutes || 0) > 0
          ? `+${attendance.totalBreakLateMinutes} mins added to shift end due to late break resume`
          : "No penalty";

      const timeline = buildActivityTimeline(attendance);
      const dailyWorkStatus = await getTodayWorkStatusForEmployee(
        employeeId,
        targetDate,
        attendance,
        new Date()
      );

      return sendSuccessResponse(res, "Today's attendance status retrieved", {
        date: targetDate,
        formattedDate: targetDate === todayDate ? formattedToday : formatDisplayDate(new Date(targetDate)),
        hasCheckedIn,
        canCheckIn,
        isShiftEnded,
        isShiftNotStarted,
        shiftStartTime,
        shiftEndTime,
        checkInTime: attendance?.checkInDisplay || null,
        isCheckInRegularized: attendance?.isCheckInRegularized || false,
        hasCheckedOut,
        checkOutTime: attendance?.checkOutDisplay || null,
        isCheckOutRegularized: attendance?.isCheckOutRegularized || false,
        totalWorkHours: attendance?.totalWorkHoursDisplay || "0h 00m",
        status: attendance?.status || "Not Checked In",
        requiredWorkHours: `${Math.round(requiredWorkMinutes / 60)} Hours`,
        originalEarliestAllowedCheckOut: attendance?.originalEarliestAllowedCheckOutDisplay || earliestCheckoutDisplay,
        earliestAllowedCheckOut: earliestCheckoutDisplay,
        elapsedMinutes,
        remainingMinutes,
        remainingTimeDisplay,
        isHoursCompleted,
        isEarlyOutApproved,
        approvedEarlyOutTime: attendance?.approvedEarlyOutTime || approvedEarlyOut?.requestedTimestamp || null,
        canCheckOut,
        trackerStatus: attendance?.trackerStatus || (hasCheckedOut ? "COMPLETED" : hasCheckedIn ? (isShiftEnded ? "STOPPED" : "RUNNING") : "NOT_STARTED"),
        activeBreak: attendance?.activeBreak || null,
        breaks: attendance?.breaks || [],
        totalBreakLateMinutes: attendance?.totalBreakLateMinutes || 0,
        breakPenaltyDisplay,
        canStartTracker,
        canPauseTracker,
        isPendingRegularization: Boolean(pendingRegularization),
        pendingRegularization: pendingRegularization || null,
        isPendingEarlyOut: Boolean(pendingEarlyOut),
        pendingEarlyOutRequest: pendingEarlyOut || null,
        approvedLeave: approvedLeave || null,
        isPendingLeave: Boolean(pendingLeave),
        pendingLeaveRequest: pendingLeave || null,
        assignedShift: targetShift
          ? {
            _id: targetShift._id,
            shiftName: targetShift.shiftName,
            startTime: targetShift.startTime,
            endTime: targetShift.endTime,
            durationHours: targetShift.durationHours,
            workHoursDisplay: targetShift.workHoursDisplay,
            color: targetShift.color,
            breakTime: targetShift.breakTime,
            teaBreakCount: targetShift.teaBreakCount,
            teaBreakDuration: targetShift.teaBreakDuration,
            teaBreaks: targetShift.teaBreaks,
          }
          : null,
        shiftCard: {
          shiftName: targetShift?.shiftName || "Standard Work Shift",
          shiftTiming: `${shiftStartTime} - ${shiftEndTime}`,
          location: "Company Office",
        },
        punchCard: {
          status: hasCheckedOut ? "Checked Out" : hasCheckedIn ? "Checked In" : "Not Yet Checked In",
          subtitle: hasCheckedOut
            ? `Recorded departure at ${attendance?.checkOutDisplay || ""}`
            : hasCheckedIn
              ? `Checked in at ${attendance?.checkInDisplay || ""}`
              : "Tap below to record your arrival.",
          buttonText: hasCheckedOut
            ? "Shift Completed"
            : hasCheckedIn
              ? "Clock Out (Check-Out)"
              : "Clock In (Check-In)",
          buttonAction: hasCheckedOut ? "NONE" : hasCheckedIn ? "CLOCK_OUT" : "CLOCK_IN",
          isEnabled: hasCheckedOut ? false : hasCheckedIn ? canCheckOut : canCheckIn,
        },
        activityTimeline: timeline,
        timelineEmptyMessage: "No punches recorded yet today.",
        showWorkPrompt: dailyWorkStatus.isWindowOpen,
        dailyWorkStatus,
      });
    } catch (error) {
      console.error("Get Today Status Error:", error);
      return sendErrorResponse(res, 500, "Failed to retrieve attendance status", error);
    }
  }

  static async applyRegularization(req, res) {
    try {
      const {
        date,
        correctionType,
        requestedTimestamp,
        reason,
        originalPunch: customOriginalPunch,
        employeeId: targetEmployeeId,
      } = req.body;

      if (!date || !date.trim()) {
        const todayNormalized = getNormalizedDateString();
        const todayDisplay = formatDisplayDate();
        return sendBadRequestResponse(
          res,
          `Date is required (e.g. '${todayNormalized}' or '${todayDisplay}')`
        );
      }
      if (!correctionType || !correctionType.trim()) {
        return sendBadRequestResponse(
          res,
          "Correction type is required (Missed Check-In, Missed Check-Out, Late In Regularization, Early Out Regularization, Leave, Half Day Leave)"
        );
      }
      if (!requestedTimestamp || !requestedTimestamp.trim()) {
        const currentTime = formatTimeDisplay(new Date());
        return sendBadRequestResponse(
          res,
          `Requested timestamp is required (e.g. '${currentTime}')`
        );
      }
      if (!reason || !reason.trim()) {
        return sendBadRequestResponse(res, "Reason for regularization is required");
      }

      let finalEmployeeId = req.user?._id;
      if (req.user?.role === "admin" && targetEmployeeId) {
        if (!mongoose.Types.ObjectId.isValid(targetEmployeeId)) {
          return sendBadRequestResponse(res, "Invalid target employee ID");
        }
        finalEmployeeId = targetEmployeeId;
      }

      const normalizedDate = getNormalizedDateString(date);
      const displayDate = formatDisplayDate(date);

      const existingPending = await AttendanceRegularizationModel.findOne({
        employee: finalEmployeeId,
        date: normalizedDate,
        correctionType: correctionType.trim(),
        status: "Pending",
      });

      if (existingPending) {
        return res.status(409).json({
          success: false,
          message: `A pending regularization request for '${correctionType.trim()}' on ${displayDate} already exists.`,
          result: existingPending,
        });
      }

      let originalPunch = customOriginalPunch;
      if (!originalPunch || !originalPunch.trim()) {
        const attendance = await AttendanceModel.findOne({
          employee: finalEmployeeId,
          date: normalizedDate,
        });

        if (correctionType.trim() === "Missed Check-In") {
          originalPunch = "Missed Check-In";
        } else if (correctionType.trim() === "Missed Check-Out") {
          originalPunch = "Missed Check-Out";
        } else if (correctionType.trim() === "Late In Regularization") {
          originalPunch = attendance?.checkInDisplay
            ? `${attendance.checkInDisplay} (Late)`
            : "Late Punch";
        } else if (
          [
            "Early Out Regularization",
            "Leave",
            "Half Day Leave",
            "Early Departure",
          ].includes(correctionType.trim())
        ) {
          originalPunch = attendance?.checkInDisplay
            ? `Checked In at ${attendance.checkInDisplay}`
            : attendance?.checkOutDisplay
              ? `${attendance.checkOutDisplay} (Early)`
              : "Leave / Early Departure Request";
        } else {
          originalPunch = "Discrepancy";
        }
      }

      const newRequest = await AttendanceRegularizationModel.create({
        employee: finalEmployeeId,
        date: normalizedDate,
        formattedDate: displayDate,
        correctionType: correctionType.trim(),
        originalPunch: originalPunch.trim(),
        requestedTimestamp: requestedTimestamp.trim(),
        reason: reason.trim(),
        status: "Pending",
        submittedBy: req.user?._id,
      });

      const populated = await AttendanceRegularizationModel.findById(newRequest._id).populate(
        "employee",
        "name firstName lastName employeeId avatarUrl email department designation"
      );

      await recordAuditLog(req, {
        action: "Submitted Attendance Regularization Request",
        category: "Attendance & Regularization",
        description: `Submitted ${correctionType.trim()} request for ${displayDate} (${requestedTimestamp.trim()})`,
        targetResource: `${displayDate} - ${correctionType.trim()}`,
      });

      const regEmpName =
        req.user?.name ||
        `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() ||
        "Employee";

      await notifyAdmins({
        title: "Attendance Regularization Request",
        message: `${regEmpName} requested regularization for ${correctionType.trim()} on ${displayDate}.`,
        category: "Attendance",
        type: "REGULARIZATION_APPLIED",
        sender: finalEmployeeId,
        senderName: regEmpName,
        senderAvatar: req.user?.avatarUrl || null,
        referenceId: newRequest._id,
        referenceModel: "AttendanceRegularization",
      });

      return sendCreatedResponse(res, "Regularization request submitted successfully!", populated);
    } catch (error) {
      console.error("Apply Regularization Error:", error);
      return sendErrorResponse(res, 500, "Failed to submit regularization request", error);
    }
  }

  static async getMyRegularizations(req, res) {
    try {
      const employeeId = req.user?._id;
      const { status, search, page = 1, limit = 10 } = req.query;

      const filter = { employee: employeeId };
      if (status && status !== "all") {
        filter.status = new RegExp(`^${status.trim()}$`, "i");
      }

      if (search && search.trim()) {
        const regex = new RegExp(search.trim(), "i");
        filter.$or = [
          { reason: regex },
          { correctionType: regex },
          { formattedDate: regex },
          { date: regex },
        ];
      }

      const skip = (parseInt(page, 10) - 1) * parseInt(limit, 10);

      const [requests, total] = await Promise.all([
        AttendanceRegularizationModel.find(filter)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(parseInt(limit, 10)),
        AttendanceRegularizationModel.countDocuments(filter),
      ]);

      return sendSuccessResponse(res, "My regularization requests retrieved successfully", {
        total,
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
        totalPages: Math.ceil(total / parseInt(limit, 10)),
        requests,
      });
    } catch (error) {
      console.error("Get My Regularizations Error:", error);
      return sendErrorResponse(res, 500, "Failed to retrieve requests", error);
    }
  }

  static async getRegularizationInbox(req, res) {
    try {
      const { status, search, correctionType, type, page = 1, limit = 10 } = req.query;

      const [allCount, pendingCount, approvedCount, rejectedCount] = await Promise.all([
        AttendanceRegularizationModel.countDocuments({}),
        AttendanceRegularizationModel.countDocuments({ status: "Pending" }),
        AttendanceRegularizationModel.countDocuments({ status: "Approved" }),
        AttendanceRegularizationModel.countDocuments({ status: "Rejected" }),
      ]);

      const counters = {
        all: allCount,
        pending: pendingCount,
        approved: approvedCount,
        rejected: rejectedCount,
      };

      const totalForPct = allCount || 0;
      const summary = {
        totalCorrections: allCount,
        all: allCount,
        pending: pendingCount,
        approved: approvedCount,
        rejected: rejectedCount,
        totalPercentage: totalForPct > 0 ? 100 : 0,
        pendingPercentage: totalForPct > 0 ? Math.round((pendingCount / totalForPct) * 100) : 0,
        approvedPercentage: totalForPct > 0 ? Math.round((approvedCount / totalForPct) * 100) : 0,
        rejectedPercentage: totalForPct > 0 ? Math.round((rejectedCount / totalForPct) * 100) : 0,
      };

      const filter = {};
      if (status && status.toLowerCase() !== "all") {
        filter.status = new RegExp(`^${status.trim()}$`, "i");
      }

      const typeFilter = correctionType || type;
      if (typeFilter && String(typeFilter).trim() && String(typeFilter).trim().toLowerCase() !== "all") {
        filter.correctionType = new RegExp(`^${String(typeFilter).trim()}$`, "i");
      }

      if (search && search.trim()) {
        const regex = new RegExp(search.trim(), "i");

        const matchingUsers = await UserModel.find({
          $or: [
            { name: regex },
            { firstName: regex },
            { lastName: regex },
            { employeeId: regex },
            { email: regex },
          ],
        }).select("_id");

        const userIds = matchingUsers.map((u) => u._id);

        filter.$or = [
          { employee: { $in: userIds } },
          { reason: regex },
          { correctionType: regex },
          { formattedDate: regex },
          { date: regex },
        ];
      }

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, parseInt(limit, 10) || 10);
      const skip = (pageNum - 1) * limitNum;

      const [requests, total] = await Promise.all([
        AttendanceRegularizationModel.find(filter)
          .populate("employee", "name firstName lastName employeeId avatarUrl email department designation")
          .populate("actionBy", "name firstName lastName email")
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limitNum),
        AttendanceRegularizationModel.countDocuments(filter),
      ]);

      return sendSuccessResponse(res, "Regularization inbox retrieved successfully", {
        summary,
        counters,
        pagination: {
          total,
          page: pageNum,
          limit: limitNum,
          totalPages: Math.ceil(total / limitNum) || 1,
        },
        requests,
      });
    } catch (error) {
      console.error("Get Regularization Inbox Error:", error);
      return sendErrorResponse(res, 500, "Failed to retrieve inbox", error);
    }
  }

  static async actionRegularization(req, res) {
    try {
      const { id } = req.params;
      const { action, managerNote = "", rejectionReason = "" } = req.body;

      if (!mongoose.Types.ObjectId.isValid(id)) {
        return sendBadRequestResponse(res, "Invalid regularization request ID");
      }

      if (!action || !["approve", "reject"].includes(action.toLowerCase())) {
        return sendBadRequestResponse(res, "Action must be either 'approve' or 'reject'");
      }

      const request = await AttendanceRegularizationModel.findById(id).populate("employee");
      if (!request) {
        return sendNotFoundResponse(res, "Regularization request not found");
      }

      if (request.status !== "Pending") {
        return sendBadRequestResponse(
          res,
          `This request has already been ${request.status.toLowerCase()} and cannot be modified.`
        );
      }

      const isApprove = action.toLowerCase() === "approve";

      if (isApprove) {
        request.status = "Approved";
        request.managerNote = managerNote ? managerNote.trim() : "Approved by administrator.";
        request.actionBy = req.user?._id;
        request.actionAt = new Date();

        let attendance = await AttendanceModel.findOne({
          employee: request.employee._id,
          date: request.date,
        });

        if (!attendance) {
          attendance = new AttendanceModel({
            employee: request.employee._id,
            date: request.date,
            formattedDate: request.formattedDate || formatDisplayDate(request.date),
            status: "Present",
          });
        }

        const requestedDateObj = combineDateAndTime(request.date, request.requestedTimestamp);

        if (request.correctionType === "Missed Check-In") {
          attendance.checkInTime = requestedDateObj;
          attendance.checkInDisplay = request.requestedTimestamp;
          attendance.isCheckInRegularized = true;
          attendance.status = "Present";
          attendance.notes = `Check-in regularized by Admin: ${request.reason}`;
        } else if (request.correctionType === "Missed Check-Out") {
          attendance.checkOutTime = requestedDateObj;
          attendance.checkOutDisplay = request.requestedTimestamp;
          attendance.isCheckOutRegularized = true;
          attendance.notes = `Check-out regularized by Admin: ${request.reason}`;

          if (attendance.checkInTime) {
            const diffMs = requestedDateObj.getTime() - new Date(attendance.checkInTime).getTime();
            const totalMinutes = Math.max(0, Math.floor(diffMs / (1000 * 60)));
            const hours = Math.floor(totalMinutes / 60);
            const mins = totalMinutes % 60;
            attendance.totalWorkMinutes = totalMinutes;
            attendance.totalWorkHoursDisplay = `${hours}h ${String(mins).padStart(2, "0")}m`;
          }
        } else if (request.correctionType === "Late In Regularization") {
          attendance.checkInTime = requestedDateObj;
          attendance.checkInDisplay = request.requestedTimestamp;
          attendance.isCheckInRegularized = true;
          attendance.status = "Present";
          attendance.notes = `Late punch regularized by Admin: ${request.reason}`;
        } else if (
          [
            "Early Out Regularization",
            "Leave",
            "Half Day Leave",
            "Early Departure",
          ].includes(request.correctionType)
        ) {
          const todayDate = getNormalizedDateString();
          attendance.isEarlyOutApproved = true;
          attendance.approvedEarlyOutTime = request.requestedTimestamp || formatTimeDisplay(new Date());

          if (request.correctionType === "Half Day Leave") {
            attendance.status = "Half Day";
          } else if (request.correctionType === "Leave") {
            attendance.status = attendance.checkInTime ? "Half Day" : "On Leave";
          }

          attendance.notes = attendance.notes
            ? `${attendance.notes} | ${request.correctionType} approved by Admin (${request.requestedTimestamp}): ${request.reason}`
            : `${request.correctionType} approved by Admin (${request.requestedTimestamp}): ${request.reason}`;

          if (request.date !== todayDate) {
            attendance.checkOutTime = requestedDateObj;
            attendance.checkOutDisplay = request.requestedTimestamp;
            attendance.isCheckOutRegularized = true;
            if (attendance.checkInTime) {
              const diffMs = requestedDateObj.getTime() - new Date(attendance.checkInTime).getTime();
              const totalMinutes = Math.max(0, Math.floor(diffMs / (1000 * 60)));
              const hours = Math.floor(totalMinutes / 60);
              const mins = totalMinutes % 60;
              attendance.totalWorkMinutes = totalMinutes;
              attendance.totalWorkHoursDisplay = `${hours}h ${String(mins).padStart(2, "0")}m`;
            }
          }
        }

        await attendance.save();
      } else {
        request.status = "Rejected";
        request.rejectionReason = rejectionReason
          ? rejectionReason.trim()
          : managerNote || "Request rejected by administrator.";
        request.actionBy = req.user?._id;
        request.actionAt = new Date();
      }

      await request.save();

      await recordAuditLog(req, {
        action: `${isApprove ? "Approved" : "Rejected"} Attendance Regularization`,
        category: "Attendance & Regularization",
        description: `${isApprove ? "Approved" : "Rejected"} ${request.correctionType} for ${request.employee?.name || "Employee"
          } on ${request.formattedDate}`,
        targetResource: `${request.employee?.name} - ${request.formattedDate}`,
      });

      const regAdminName =
        req.user?.name ||
        `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() ||
        "Admin";

      await notifyUser(request.employee?._id || request.employee, {
        title: `Regularization ${isApprove ? "Approved" : "Rejected"}`,
        message: `Your regularization request for ${request.correctionType} on ${request.formattedDate} was ${isApprove ? "approved" : "rejected"} by ${regAdminName}.${!isApprove && request.rejectionReason ? ` Reason: ${request.rejectionReason}` : ""}`,
        category: "Attendance",
        type: isApprove ? "REGULARIZATION_APPROVED" : "REGULARIZATION_REJECTED",
        sender: req.user?._id,
        senderName: regAdminName,
        senderAvatar: req.user?.avatarUrl || null,
        referenceId: request._id,
        referenceModel: "AttendanceRegularization",
      });

      return sendSuccessResponse(
        res,
        `Attendance regularization request ${request.status.toLowerCase()} successfully!`,
        request
      );
    } catch (error) {
      console.error("Action Regularization Error:", error);
      return sendErrorResponse(res, 500, "Failed to update regularization request", error);
    }
  }

  static async startTracker(req, res) {
    try {
      const employeeId = req.user?._id;
      const isAdmin = req.user?.role === "admin";
      if (!employeeId) {
        return sendBadRequestResponse(res, "Authentication required");
      }

      const todayDate = getNormalizedDateString();
      const now = new Date();

      let activeShift = null;
      if (!isAdmin) {
        const user = await UserModel.findById(employeeId)
          .populate("shift")
          .populate("shiftAndSchedule.shift");
        activeShift = user?.shift || user?.shiftAndSchedule?.shift || null;
        if (!activeShift) {
          activeShift =
            (await ShiftModel.findOne({ isDefault: true, status: "Active" })) ||
            (await ShiftModel.findOne({ status: "Active" }));
        }
      }

      const shiftStartTime = activeShift?.startTime || "09:00 AM";
      const shiftEndTime = activeShift?.endTime || "06:00 PM";
      const targetDate = isAdmin ? todayDate : getLogicalShiftDate(shiftStartTime, shiftEndTime, now);

      let attendance = await AttendanceModel.findOne({
        employee: employeeId,
        date: targetDate,
      });

      if (!attendance || !attendance.checkInTime) {
        return sendBadRequestResponse(
          res,
          "You have not checked in yet! Please check in first before starting the tracker."
        );
      }

      if (attendance.checkOutTime) {
        return sendBadRequestResponse(
          res,
          `You have already checked out for today at ${attendance.checkOutDisplay}.`
        );
      }

      const {
        modified,
        shouldNotifyResume,
        breakToNotify,
        shouldNotifyShiftComplete,
        shiftEndTime: resolvedShiftEnd,
      } = syncAttendanceBreakStatus(attendance, activeShift, now);
      if (modified) {
        await attendance.save();
        if (shouldNotifyResume && breakToNotify) {
          sendBreakResumeNotification(attendance.employee, breakToNotify, attendance._id).catch(() => { });
        }
        if (shouldNotifyShiftComplete) {
          sendShiftCompleteNotification(attendance.employee, resolvedShiftEnd, attendance._id).catch(() => { });
        }
      }

      if (
        attendance.trackerStatus === "STOPPED" ||
        evaluateShiftTiming(shiftStartTime, shiftEndTime, now).isShiftEnded
      ) {
        return sendBadRequestResponse(
          res,
          "Shift time has ended. Tracker cannot be resumed."
        );
      }

      if (attendance.trackerStatus === "RUNNING" && !attendance.activeBreak && !attendance.activePause) {
        return sendSuccessResponse(res, "Tracker is already running.", {
          trackerStatus: attendance.trackerStatus,
          earliestAllowedCheckOut: attendance.earliestAllowedCheckOutDisplay,
          totalBreakLateMinutes: attendance.totalBreakLateMinutes || 0,
          totalManualPauseMinutes: attendance.totalManualPauseMinutes || 0,
          totalWorkHours: attendance.totalWorkHoursDisplay,
          breaks: attendance.breaks,
        });
      }

      const result = await resumeEmployeeTracker(attendance, now, activeShift?.startTime);

      await recordAuditLog(req, {
        action: "Started / Resumed Attendance Tracker",
        category: "Attendance & Breaks",
        description: `Employee resumed tracker. ${result.penaltyMessage}`,
        targetResource: `${attendance.date} - Tracker Resumed`,
      });

      let responseMsg = "";
      if (result.resumedType === "MANUAL_PAUSE") {
        responseMsg =
          result.pausedMinutes > 0
            ? `Tracker resumed successfully! You paused for ${result.pausedMinutes} minute(s). ${result.pausedMinutes} minute(s) added to your shift checkout time. Earliest checkout is now ${attendance.earliestAllowedCheckOutDisplay}.`
            : "Tracker resumed successfully from manual pause.";
      } else {
        responseMsg =
          result.lateMinutes > 0
            ? `Tracker started! You resumed ${result.lateMinutes} minute(s) late after ${result.resumedBreak?.name || "break"}. ${result.lateMinutes} minute(s) added to your shift end time. New earliest checkout is ${attendance.earliestAllowedCheckOutDisplay}.`
            : `Tracker started successfully! Resumed on time from ${result.resumedBreak?.name || "break"}.`;
      }

      return sendSuccessResponse(
        res,
        responseMsg,
        {
          trackerStatus: attendance.trackerStatus,
          resumedType: result.resumedType,
          lateMinutesAdded: result.lateMinutes || 0,
          manualPauseMinutesAdded: result.pausedMinutes || 0,
          totalBreakLateMinutes: attendance.totalBreakLateMinutes || 0,
          totalManualPauseMinutes: attendance.totalManualPauseMinutes || 0,
          originalEarliestAllowedCheckOut: attendance.originalEarliestAllowedCheckOutDisplay,
          earliestAllowedCheckOut: attendance.earliestAllowedCheckOutDisplay,
          totalWorkHours: attendance.totalWorkHoursDisplay,
          activeBreak: null,
          activePause: null,
          resumedBreak: result.resumedBreak,
          manualPauses: attendance.manualPauses || [],
          breaks: attendance.breaks,
          notes: attendance.notes,
        }
      );
    } catch (error) {
      console.error("Start Tracker Error:", error);
      return sendErrorResponse(res, 500, "Failed to start tracker", error);
    }
  }

  static async pauseTracker(req, res) {
    try {
      const employeeId = req.user?._id;
      const isAdmin = req.user?.role === "admin";
      if (!employeeId) {
        return sendBadRequestResponse(res, "Authentication required");
      }

      const todayDate = getNormalizedDateString();
      const now = new Date();

      let activeShift = null;
      if (!isAdmin) {
        const user = await UserModel.findById(employeeId)
          .populate("shift")
          .populate("shiftAndSchedule.shift");
        activeShift = user?.shift || user?.shiftAndSchedule?.shift || null;
        if (!activeShift) {
          activeShift =
            (await ShiftModel.findOne({ isDefault: true, status: "Active" })) ||
            (await ShiftModel.findOne({ status: "Active" }));
        }
      }

      const shiftStartTime = activeShift?.startTime || "09:00 AM";
      const shiftEndTime = activeShift?.endTime || "06:00 PM";
      const targetDate = isAdmin ? todayDate : getLogicalShiftDate(shiftStartTime, shiftEndTime, now);

      let attendance = await AttendanceModel.findOne({
        employee: employeeId,
        date: targetDate,
      });

      if (!attendance || !attendance.checkInTime) {
        return sendBadRequestResponse(res, "You have not checked in today.");
      }

      if (attendance.checkOutTime) {
        return sendBadRequestResponse(res, "You have already checked out for today.");
      }

      if (attendance.trackerStatus === "ON_BREAK" || attendance.trackerStatus === "BREAK_ENDED_PENDING_START") {
        return sendBadRequestResponse(
          res,
          `Tracker is already stopped for scheduled break (${attendance.activeBreak?.name || "Break"}).`
        );
      }

      if (attendance.trackerStatus === "PAUSED") {
        return sendBadRequestResponse(
          res,
          "Tracker is already paused."
        );
      }

      const body = req.body || {};
      const reason = body.reason || body.breakName || "Manual Pause / Personal Reason";

      await pauseEmployeeTracker(attendance, reason, now);

      await recordAuditLog(req, {
        action: "Paused Attendance Tracker",
        category: "Attendance & Breaks",
        description: `Employee paused tracker. Reason: ${reason}`,
        targetResource: `${attendance.date} - ${reason}`,
      });

      const dailyWorkStatus = await getTodayWorkStatusForEmployee(
        employeeId,
        targetDate,
        attendance,
        now
      );

      return sendSuccessResponse(res, `Tracker paused successfully (${reason}).`, {
        trackerStatus: attendance.trackerStatus,
        activePause: attendance.activePause,
        activeBreak: attendance.activeBreak || null,
        totalManualPauseMinutes: attendance.totalManualPauseMinutes || 0,
        manualPauses: attendance.manualPauses || [],
        breaks: attendance.breaks,
        earliestAllowedCheckOut: attendance.earliestAllowedCheckOutDisplay,
        showWorkPrompt: dailyWorkStatus.isWindowOpen,
        workEditDeadlineMinutes: WORK_EDIT_WINDOW_MINUTES,
        workWindowExpiresAt: dailyWorkStatus.windowExpiresAt,
        dailyWorkStatus,
      });
    } catch (error) {
      console.error("Pause Tracker Error:", error);
      return sendErrorResponse(res, 500, "Failed to pause tracker", error);
    }
  }

  static async getBreakSummary(req, res) {
    try {
      const employeeId = req.user?._id;
      if (!employeeId) {
        return sendBadRequestResponse(res, "Authentication required");
      }

      const todayDate = getNormalizedDateString();
      const attendance = await AttendanceModel.findOne({
        employee: employeeId,
        date: todayDate,
      });

      if (!attendance || !attendance.checkInTime) {
        return sendSuccessResponse(res, "No active attendance record found for today", {
          hasCheckedIn: false,
          trackerStatus: "NOT_STARTED",
          breaks: [],
          totalBreakLateMinutes: 0,
        });
      }

      const user = await UserModel.findById(employeeId)
        .populate("shift")
        .populate("shiftAndSchedule.shift");
      const activeShift =
        user?.shift ||
        user?.shiftAndSchedule?.shift ||
        (await ShiftModel.findOne({ isDefault: true, status: "Active" }));

      const { modified, shouldNotifyResume, breakToNotify } = syncAttendanceBreakStatus(attendance, activeShift, new Date());
      if (modified) {
        await attendance.save();
        if (shouldNotifyResume && breakToNotify) {
          sendBreakResumeNotification(attendance.employee, breakToNotify, attendance._id).catch(() => { });
        }
      }

      const totalBreakLateMinutes = attendance.totalBreakLateMinutes || 0;
      const totalManualPauseMinutes = attendance.totalManualPauseMinutes || 0;
      const totalDelay = totalBreakLateMinutes + totalManualPauseMinutes;

      let penaltyMessage = "No penalties or pause delays today";
      if (totalBreakLateMinutes > 0 && totalManualPauseMinutes > 0) {
        penaltyMessage = `+${totalDelay} minute(s) added to shift end (${totalBreakLateMinutes}m break late + ${totalManualPauseMinutes}m manual pause)`;
      } else if (totalBreakLateMinutes > 0) {
        penaltyMessage = `+${totalBreakLateMinutes} minute(s) added to shift end due to late break resume`;
      } else if (totalManualPauseMinutes > 0) {
        penaltyMessage = `+${totalManualPauseMinutes} minute(s) added to shift end due to manual pause`;
      }

      return sendSuccessResponse(res, "Break summary retrieved successfully", {
        trackerStatus: attendance.trackerStatus,
        activeBreak: attendance.activeBreak,
        activePause: attendance.activePause || null,
        breaks: attendance.breaks,
        manualPauses: attendance.manualPauses || [],
        totalBreakLateMinutes,
        totalManualPauseMinutes,
        originalEarliestAllowedCheckOut: attendance.originalEarliestAllowedCheckOutDisplay,
        earliestAllowedCheckOut: attendance.earliestAllowedCheckOutDisplay,
        totalWorkMinutes: attendance.totalWorkMinutes,
        totalWorkHoursDisplay: attendance.totalWorkHoursDisplay,
        penaltyMessage,
      });
    } catch (error) {
      console.error("Get Break Summary Error:", error);
      return sendErrorResponse(res, 500, "Failed to retrieve break summary", error);
    }
  }

  static async getMonthlyHistory(req, res) {
    try {
      let targetEmployeeId = req.query.employeeId || req.query.employee;
      if (!targetEmployeeId || req.user?.role === "employee") {
        targetEmployeeId = req.user?._id;
      }

      if (!targetEmployeeId || !mongoose.Types.ObjectId.isValid(targetEmployeeId)) {
        return sendBadRequestResponse(res, "Invalid employee ID");
      }

      const now = new Date();
      const monthNames = [
        "January", "February", "March", "April", "May", "June",
        "July", "August", "September", "October", "November", "December"
      ];

      let targetMonth = req.query.month;
      let targetYear = req.query.year ? parseInt(req.query.year, 10) : now.getFullYear();

      if (req.query.cycle && typeof req.query.cycle === "string") {
        const parts = req.query.cycle.trim().split(" ");
        if (parts.length >= 2) {
          targetMonth = parts[0];
          targetYear = parseInt(parts[1], 10) || targetYear;
        } else {
          targetMonth = parts[0];
        }
      }

      let monthNum;
      if (targetMonth) {
        if (/^\d{1,2}$/.test(String(targetMonth))) {
          monthNum = parseInt(targetMonth, 10);
        } else {
          const idx = monthNames.findIndex((m) => m.toLowerCase() === String(targetMonth).toLowerCase());
          monthNum = idx >= 0 ? idx + 1 : now.getMonth() + 1;
        }
      } else {
        monthNum = now.getMonth() + 1;
      }

      const paddedMonth = String(monthNum).padStart(2, "0");
      const monthPrefix = `${targetYear}-${paddedMonth}`;
      const monthName = monthNames[monthNum - 1];

      const records = await AttendanceModel.find({
        employee: targetEmployeeId,
        date: new RegExp(`^${monthPrefix}`),
      })
        .sort({ date: -1 })
        .lean();

      let presentDays = 0;
      let lateDays = 0;
      let halfDays = 0;
      let absentDays = 0;
      let totalWorkMinutes = 0;

      const history = records.map((item) => {
        const st = item.status || "Present";
        if (st === "Present") presentDays++;
        else if (st === "Late") lateDays++;
        else if (st === "Half Day") halfDays++;
        else if (st === "Absent") absentDays++;

        totalWorkMinutes += item.totalWorkMinutes || 0;

        return {
          _id: item._id,
          date: item.date,
          formattedDate: item.formattedDate || item.date,
          checkInTime: item.checkInDisplay || null,
          checkOutTime: item.checkOutDisplay || null,
          totalWorkHours: item.totalWorkHoursDisplay || "0h 00m",
          status: item.status || "Present",
          isCheckInRegularized: Boolean(item.isCheckInRegularized),
          isCheckOutRegularized: Boolean(item.isCheckOutRegularized),
          breaksCount: Array.isArray(item.breaks) ? item.breaks.length : 0,
          totalBreakLateMinutes: item.totalBreakLateMinutes || 0,
        };
      });

      const totalHours = Math.floor(totalWorkMinutes / 60);
      const totalMins = totalWorkMinutes % 60;
      const totalHoursDisplay = `${totalHours}h ${String(totalMins).padStart(2, "0")}m`;

      return sendSuccessResponse(res, "Monthly attendance history retrieved successfully", {
        month: monthName,
        year: targetYear,
        cycle: `${monthName} ${targetYear}`,
        summary: {
          totalDays: records.length,
          presentDays,
          lateDays,
          halfDays,
          absentDays,
          totalHours: totalHoursDisplay,
        },
        records: history,
      });
    } catch (error) {
      console.error("Get Monthly History Error:", error);
      return sendErrorResponse(res, 500, "Failed to retrieve monthly attendance history", error);
    }
  }

  static async getAdminDailyReport(req, res) {
    try {
      const {
        date,
        selectedDate,
        day,
        month,
        year,
        status = "All",
        shift,
        search,
        page = 1,
        limit = 10,
        sortBy = "name",
        sortOrder = "asc",
      } = req.query;

      const rawDateInput = req.params.date || date || selectedDate;
      let parsedDateObj = null;

      if (rawDateInput && String(rawDateInput).trim()) {
        parsedDateObj = parseCalendarDate(rawDateInput);
        if (!parsedDateObj) {
          return sendBadRequestResponse(
            res,
            "Invalid date format. Please use YYYY-MM-DD or DD-MM-YYYY (e.g. 2026-11-18 or 18-11-2026)."
          );
        }
      } else if (day && month && year) {
        parsedDateObj = parseCalendarDate(`${year}-${month}-${day}`);
        if (!parsedDateObj) {
          return sendBadRequestResponse(
            res,
            "Invalid day, month, or year provided."
          );
        }
      } else {
        parsedDateObj = parseCalendarDate();
      }

      const targetDate = getNormalizedDateString(parsedDateObj);
      const todayDateStr = getNormalizedDateString();
      const formattedToday = formatDisplayDate(parsedDateObj);
      const dayNames = [
        "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
      ];
      const prevDateObj = new Date(
        parsedDateObj.getFullYear(),
        parsedDateObj.getMonth(),
        parsedDateObj.getDate() - 1
      );
      const nextDateObj = new Date(
        parsedDateObj.getFullYear(),
        parsedDateObj.getMonth(),
        parsedDateObj.getDate() + 1
      );
      const targetMonthPrefix = targetDate.slice(0, 7);

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, parseInt(limit, 10) || 10);
      const skip = (pageNum - 1) * limitNum;

      const baseUserFilter = {
        role: "employee",
        isUserDeleted: { $ne: true },
        employeeStatus: { $ne: "Terminated" },
      };

      if (shift && mongoose.Types.ObjectId.isValid(shift)) {
        baseUserFilter.shift = new mongoose.Types.ObjectId(shift);
      }

      const allEmployees = await UserModel.find(baseUserFilter)
        .select("name firstName lastName email employeeId avatarUrl designation shift")
        .populate("designation", "designationName")
        .populate("shift", "shiftName startTime endTime workHoursDisplay")
        .lean();

      const employeeIds = allEmployees.map((e) => e._id);

      const [attendances, leaves, monthAttendanceDates] = await Promise.all([
        AttendanceModel.find({
          employee: { $in: employeeIds },
          date: targetDate,
        })
          .populate("shift", "shiftName startTime endTime workHoursDisplay")
          .lean(),
        LeaveModel.find({
          employee: { $in: employeeIds },
          status: "Approved",
          fromDate: { $lte: targetDate },
          toDate: { $gte: targetDate },
          isDeleted: { $ne: true },
        }).lean(),
        AttendanceModel.distinct("date", {
          date: { $regex: `^${targetMonthPrefix}` },
        }),
      ]);

      const attendanceMap = new Map();
      attendances.forEach((att) => {
        attendanceMap.set(String(att.employee), att);
      });

      const leaveMap = new Map();
      leaves.forEach((lv) => {
        leaveMap.set(String(lv.employee), lv);
      });

      let presentCount = 0;
      let lateCount = 0;
      let halfDayCount = 0;
      let absentCount = 0;
      let onLeaveCount = 0;
      let regularizedCount = 0;

      const reportRows = allEmployees.map((emp) => {
        const empIdStr = String(emp._id);
        const att = attendanceMap.get(empIdStr);
        const leave = leaveMap.get(empIdStr);

        let finalStatus = "Absent";
        let checkInDisplay = null;
        let checkOutDisplay = null;
        let totalWorkHours = "0h 00m";
        let overtimeMinutes = 0;
        let isCheckInRegularized = false;
        let isCheckOutRegularized = false;
        let attendanceId = null;
        let activeShift = att?.shift || emp.shift || null;

        if (att) {
          attendanceId = att._id;
          finalStatus = att.status || (att.checkInTime ? "Present" : "Absent");
          checkInDisplay = att.checkInDisplay || null;
          checkOutDisplay = att.checkOutDisplay || null;
          totalWorkHours = att.totalWorkHoursDisplay || "0h 00m";
          overtimeMinutes = att.overtimeMinutes || 0;
          isCheckInRegularized = Boolean(att.isCheckInRegularized);
          isCheckOutRegularized = Boolean(att.isCheckOutRegularized);
        } else if (leave) {
          finalStatus = "On Leave";
        } else {
          finalStatus = "Absent";
        }

        const normalizedStatus = String(finalStatus).trim();
        if (normalizedStatus === "Present") presentCount++;
        else if (normalizedStatus === "Late") lateCount++;
        else if (normalizedStatus === "Half Day") halfDayCount++;
        else if (normalizedStatus === "On Leave") onLeaveCount++;
        else if (normalizedStatus === "Regularized") regularizedCount++;
        else absentCount++;

        const displayName =
          emp.name ||
          `${emp.firstName || ""} ${emp.lastName || ""}`.trim() ||
          "Employee";

        const effectiveId = attendanceId || emp._id;
        const effectiveAttendanceId = attendanceId || emp._id;
        const effectiveCheckIn = checkInDisplay || "--:--";
        const effectiveCheckOut = checkOutDisplay || "--:--";

        const reqMins =
          att?.requiredWorkMinutes ||
          (activeShift?.durationHours ? activeShift.durationHours * 60 : 540);
        const effectiveOvertime =
          overtimeMinutes > 0
            ? overtimeMinutes
            : checkOutDisplay && att?.totalWorkMinutes > reqMins
              ? Math.max(0, att.totalWorkMinutes - reqMins)
              : 0;

        return {
          _id: effectiveId,
          attendanceId: effectiveAttendanceId,
          date: targetDate,
          formattedDate: formattedToday,
          status: finalStatus,
          checkInTime: effectiveCheckIn,
          checkOutTime: effectiveCheckOut,
          totalWorkHours,
          overtimeMinutes: effectiveOvertime,
          isCheckInRegularized,
          isCheckOutRegularized,
          hasAttendanceRecord: Boolean(attendanceId),
          employee: {
            _id: emp._id,
            employeeId: emp.employeeId || "N/A",
            name: displayName,
            firstName: emp.firstName || "",
            lastName: emp.lastName || "",
            email: emp.email,
            avatarUrl: emp.avatarUrl || null,
            designation: emp.designation?.designationName || "Employee",
          },
          shift: activeShift
            ? {
              _id: activeShift._id,
              shiftName: activeShift.shiftName,
              startTime: activeShift.startTime,
              endTime: activeShift.endTime,
              workHoursDisplay: activeShift.workHoursDisplay || "9 Hours",
            }
            : null,
        };
      });

      let filteredRows = reportRows;

      if (search && String(search).trim()) {
        const cleanSearch = String(search).trim().toLowerCase();
        filteredRows = filteredRows.filter((r) => {
          const emp = r.employee || {};
          return (
            String(emp.name || "").toLowerCase().includes(cleanSearch) ||
            String(emp.firstName || "").toLowerCase().includes(cleanSearch) ||
            String(emp.lastName || "").toLowerCase().includes(cleanSearch) ||
            String(emp.email || "").toLowerCase().includes(cleanSearch) ||
            String(emp.employeeId || "").toLowerCase().includes(cleanSearch)
          );
        });
      }

      if (status && status !== "All") {
        const cleanStatus = String(status).trim().toLowerCase();
        filteredRows = filteredRows.filter((r) => {
          const rowStatus = String(r.status).trim().toLowerCase();
          if (cleanStatus === "present") {
            return rowStatus === "present" || rowStatus === "regularized";
          }
          return rowStatus === cleanStatus;
        });
      }

      filteredRows.sort((a, b) => {
        let valA = a.employee.name.toLowerCase();
        let valB = b.employee.name.toLowerCase();
        if (sortBy === "employeeId") {
          valA = a.employee.employeeId.toLowerCase();
          valB = b.employee.employeeId.toLowerCase();
        } else if (sortBy === "status") {
          valA = a.status.toLowerCase();
          valB = b.status.toLowerCase();
        } else if (sortBy === "checkInTime") {
          valA = a.checkInTime || "";
          valB = b.checkInTime || "";
        }
        if (sortOrder === "desc") {
          return valA > valB ? -1 : valA < valB ? 1 : 0;
        }
        return valA < valB ? -1 : valA > valB ? 1 : 0;
      });

      const totalFiltered = filteredRows.length;
      const paginatedRecords = filteredRows.slice(skip, skip + limitNum);

      const sortedMonthDates = (monthAttendanceDates || []).filter(Boolean).sort();
      const totalEmpCount = allEmployees.length;
      const effectivePresent = presentCount + regularizedCount;
      const presentPercentage = totalEmpCount
        ? Math.round((effectivePresent / totalEmpCount) * 100)
        : 0;
      const absentPercentage = totalEmpCount
        ? Math.round((absentCount / totalEmpCount) * 100)
        : 0;
      const onLeavePercentage = totalEmpCount
        ? Math.round((onLeaveCount / totalEmpCount) * 100)
        : 0;
      const latePercentage = totalEmpCount
        ? Math.round((lateCount / totalEmpCount) * 100)
        : 0;

      return sendSuccessResponse(res, "Daily attendance report retrieved successfully", {
        date: targetDate,
        selectedDate: targetDate,
        formattedDate: formattedToday,
        calendar: {
          selectedDate: targetDate,
          formattedDate: formattedToday,
          dayOfWeek: dayNames[parsedDateObj.getDay()],
          month: parsedDateObj.getMonth() + 1,
          year: parsedDateObj.getFullYear(),
          isToday: targetDate === todayDateStr,
          isFutureDate: targetDate > todayDateStr,
          previousDate: getNormalizedDateString(prevDateObj),
          nextDate: getNormalizedDateString(nextDateObj),
          datesWithAttendance: sortedMonthDates,
        },
        summary: {
          all: totalEmpCount,
          totalEmployees: totalEmpCount,
          present: effectivePresent,
          late: lateCount,
          halfDay: halfDayCount,
          onLeave: onLeaveCount,
          absent: absentCount,
          regularized: regularizedCount,
          totalPercentage: totalEmpCount > 0 ? 100 : 0,
          presentPercentage,
          absentPercentage,
          onLeavePercentage,
          latePercentage,
          attendancePercentage: totalEmpCount
            ? Math.round(((presentCount + lateCount + regularizedCount) / totalEmpCount) * 100)
            : 0,
        },
        pagination: {
          total: totalFiltered,
          page: pageNum,
          limit: limitNum,
          totalPages: Math.ceil(totalFiltered / limitNum) || 1,
        },
        records: paginatedRecords,
      });
    } catch (error) {
      console.error("Get Admin Daily Report Error:", error);
      return sendErrorResponse(res, 500, "Failed to fetch daily attendance report", error);
    }
  }

  static async getAdminHistory(req, res) {
    try {
      const {
        startDate,
        endDate,
        date,
        month,
        year,
        employeeId,
        status = "All",
        search,
        page = 1,
        limit = 15,
        sortBy = "date",
        sortOrder = "desc",
      } = req.query;

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, parseInt(limit, 10) || 15);
      const skip = (pageNum - 1) * limitNum;

      const now = new Date();
      const monthNames = [
        "January", "February", "March", "April", "May", "June",
        "July", "August", "September", "October", "November", "December",
      ];

      const queryFilter = {};

      if (startDate && endDate) {
        queryFilter.date = {
          $gte: getNormalizedDateString(startDate),
          $lte: getNormalizedDateString(endDate),
        };
      } else if (date) {
        queryFilter.date = getNormalizedDateString(date);
      } else if (month || year) {
        let y = year ? parseInt(year, 10) : now.getFullYear();
        let m = month;
        let monthNum;
        if (m) {
          if (/^\d{1,2}$/.test(String(m))) {
            monthNum = parseInt(m, 10);
          } else {
            const idx = monthNames.findIndex(
              (name) => name.toLowerCase() === String(m).toLowerCase()
            );
            monthNum = idx >= 0 ? idx + 1 : now.getMonth() + 1;
          }
        } else {
          monthNum = now.getMonth() + 1;
        }
        const paddedMonth = String(monthNum).padStart(2, "0");
        queryFilter.date = new RegExp(`^${y}-${paddedMonth}`);
      }

      if (status && status !== "All") {
        queryFilter.status = new RegExp(`^${String(status).trim()}$`, "i");
      }

      let employeeQuery = { isUserDeleted: { $ne: true } };
      let applyEmployeeFilter = false;

      if (employeeId && String(employeeId).trim()) {
        applyEmployeeFilter = true;
        const cleanEmpId = String(employeeId).trim();
        if (mongoose.Types.ObjectId.isValid(cleanEmpId)) {
          employeeQuery._id = new mongoose.Types.ObjectId(cleanEmpId);
        } else {
          employeeQuery.employeeId = cleanEmpId;
        }
      }

      if (search && String(search).trim()) {
        applyEmployeeFilter = true;
        const rgx = new RegExp(String(search).trim(), "i");
        employeeQuery.$or = [
          { name: rgx },
          { firstName: rgx },
          { lastName: rgx },
          { email: rgx },
          { employeeId: rgx },
        ];
      }

      if (applyEmployeeFilter) {
        const matchedEmployees = await UserModel.find(employeeQuery).select("_id").lean();
        const matchedIds = matchedEmployees.map((e) => e._id);
        queryFilter.employee = { $in: matchedIds };
      }

      const sortOptions = {};
      const order = sortOrder === "asc" ? 1 : -1;
      if (sortBy === "date") sortOptions.date = order;
      else if (sortBy === "createdAt") sortOptions.createdAt = order;
      else if (sortBy === "status") sortOptions.status = order;
      else sortOptions.date = -1;
      sortOptions._id = -1;

      const [total, records, summaryAgg] = await Promise.all([
        AttendanceModel.countDocuments(queryFilter),
        AttendanceModel.find(queryFilter)
          .populate({
            path: "employee",
            select: "name firstName lastName email employeeId avatarUrl designation",
            populate: { path: "designation", select: "designationName" },
          })
          .populate("shift", "shiftName startTime endTime workHoursDisplay")
          .sort(sortOptions)
          .skip(skip)
          .limit(limitNum)
          .lean(),
        AttendanceModel.aggregate([
          { $match: queryFilter },
          { $group: { _id: "$status", count: { $sum: 1 } } },
        ]),
      ]);

      const counts = {
        present: 0,
        late: 0,
        halfDay: 0,
        absent: 0,
        onLeave: 0,
        regularized: 0,
      };

      summaryAgg.forEach((item) => {
        const st = String(item._id || "").trim().toLowerCase();
        if (st === "present") counts.present += item.count;
        else if (st === "late") counts.late += item.count;
        else if (st === "half day") counts.halfDay += item.count;
        else if (st === "absent") counts.absent += item.count;
        else if (st === "on leave") counts.onLeave += item.count;
        else if (st === "regularized") counts.regularized += item.count;
      });

      const formattedList = records.map((item) => {
        const emp = item.employee;
        const displayName =
          emp?.name ||
          `${emp?.firstName || ""} ${emp?.lastName || ""}`.trim() ||
          "Employee";

        const reqMins =
          item.requiredWorkMinutes ||
          (item.shift?.durationHours ? item.shift.durationHours * 60 : 540);
        const computedOvertime =
          item.overtimeMinutes && item.overtimeMinutes > 0
            ? item.overtimeMinutes
            : item.checkOutTime && item.totalWorkMinutes > reqMins
              ? Math.max(0, item.totalWorkMinutes - reqMins)
              : 0;

        return {
          _id: item._id,
          date: item.date,
          formattedDate: item.formattedDate || formatDisplayDate(item.date),
          status: item.status || "Present",
          checkInTime: item.checkInDisplay || null,
          checkOutTime: item.checkOutDisplay || null,
          totalWorkHours: item.totalWorkHoursDisplay || "0h 00m",
          totalWorkMinutes: item.totalWorkMinutes || 0,
          overtimeMinutes: computedOvertime,
          isCheckInRegularized: Boolean(item.isCheckInRegularized),
          isCheckOutRegularized: Boolean(item.isCheckOutRegularized),
          notes: item.notes || "",
          employee: {
            _id: emp?._id || null,
            employeeId: emp?.employeeId || "N/A",
            name: displayName,
            email: emp?.email || "",
            avatarUrl: emp?.avatarUrl || null,
            designation: emp?.designation?.designationName || "Employee",
          },
          shift: item.shift
            ? {
              _id: item.shift._id,
              shiftName: item.shift.shiftName,
              startTime: item.shift.startTime,
              endTime: item.shift.endTime,
              workHoursDisplay: item.shift.workHoursDisplay || "9 Hours",
            }
            : null,
          createdAt: item.createdAt,
        };
      });

      return sendSuccessResponse(res, "Admin attendance history retrieved successfully", {
        summary: {
          totalRecords: total,
          present: counts.present + counts.regularized,
          late: counts.late,
          halfDay: counts.halfDay,
          absent: counts.absent,
          onLeave: counts.onLeave,
          regularized: counts.regularized,
        },
        pagination: {
          total,
          page: pageNum,
          limit: limitNum,
          totalPages: Math.ceil(total / limitNum) || 1,
        },
        records: formattedList,
      });
    } catch (error) {
      console.error("Get Admin Attendance History Error:", error);
      return sendErrorResponse(res, 500, "Failed to retrieve attendance history", error);
    }
  }

  static async getAdminSummary(req, res) {
    try {
      const {
        date,
        month,
        year,
        department,
        departmentId,
      } = req.query;

      const now = new Date();
      const targetDate = date ? getNormalizedDateString(date) : getNormalizedDateString();
      const formattedToday = formatDisplayDate(targetDate);

      const monthNames = [
        "January", "February", "March", "April", "May", "June",
        "July", "August", "September", "October", "November", "December",
      ];

      let targetYear = year ? parseInt(year, 10) : now.getFullYear();
      let targetMonthNum;
      if (month) {
        if (/^\d{1,2}$/.test(String(month))) {
          targetMonthNum = parseInt(month, 10);
        } else {
          const idx = monthNames.findIndex(
            (m) => m.toLowerCase() === String(month).toLowerCase()
          );
          targetMonthNum = idx >= 0 ? idx + 1 : now.getMonth() + 1;
        }
      } else {
        targetMonthNum = now.getMonth() + 1;
      }

      const paddedMonth = String(targetMonthNum).padStart(2, "0");
      const monthPrefix = `${targetYear}-${paddedMonth}`;
      const monthLabel = `${monthNames[targetMonthNum - 1]} ${targetYear}`;

      const employeeBaseFilter = {
        role: "employee",
        isUserDeleted: { $ne: true },
        employeeStatus: { $ne: "Terminated" },
      };

      const rawDept = String(departmentId || department || "")
        .replace(/^Dept:\s*/i, "")
        .trim();
      if (
        rawDept &&
        rawDept.toLowerCase() !== "all" &&
        rawDept.toLowerCase() !== "all departments"
      ) {
        if (mongoose.Types.ObjectId.isValid(rawDept)) {
          employeeBaseFilter.department = rawDept;
        } else {
          const foundDept = await DepartmentModel.findOne({
            departmentName: new RegExp(`^${rawDept.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
            isDeleted: false,
          }).select("_id");
          if (foundDept) {
            employeeBaseFilter.department = foundDept._id;
          }
        }
      }

      const allActiveEmployees = await UserModel.find(employeeBaseFilter)
        .select("_id name")
        .lean();

      const totalEmployeesCount = allActiveEmployees.length;
      const employeeIds = allActiveEmployees.map((e) => e._id);

      const [
        todayAttendances,
        todayLeaves,
        monthAttendancesAgg,
        pendingRegularizationsCount,
      ] = await Promise.all([
        AttendanceModel.find({
          employee: { $in: employeeIds },
          date: targetDate,
        })
          .populate("shift", "shiftName startTime endTime")
          .lean(),
        LeaveModel.find({
          employee: { $in: employeeIds },
          status: "Approved",
          fromDate: { $lte: targetDate },
          toDate: { $gte: targetDate },
          isDeleted: { $ne: true },
        })
          .select("employee")
          .lean(),
        AttendanceModel.aggregate([
          {
            $match: {
              employee: { $in: employeeIds },
              date: new RegExp(`^${monthPrefix}`),
            },
          },
          {
            $group: {
              _id: "$status",
              count: { $sum: 1 },
              totalMinutes: { $sum: "$totalWorkMinutes" },
              totalOvertime: { $sum: "$overtimeMinutes" },
            },
          },
        ]),
        AttendanceRegularizationModel.countDocuments({
          employee: { $in: employeeIds },
          status: "Pending",
        }),
      ]);

      const todayAttMap = new Map();
      todayAttendances.forEach((att) => {
        todayAttMap.set(String(att.employee), att);
      });

      const todayLeaveSet = new Set(todayLeaves.map((lv) => String(lv.employee)));

      let todayPresent = 0;
      let todayLate = 0;
      let todayHalfDay = 0;
      let todayOnLeave = 0;
      let todayRegularized = 0;
      let todayAbsent = 0;

      allActiveEmployees.forEach((emp) => {
        const empIdStr = String(emp._id);
        const att = todayAttMap.get(empIdStr);
        let st = "Absent";
        if (att) {
          st = String(att.status || (att.checkInTime ? "Present" : "Absent")).trim();
        } else if (todayLeaveSet.has(empIdStr)) {
          st = "On Leave";
        }
        if (st === "Present") todayPresent++;
        else if (st === "Late") todayLate++;
        else if (st === "Half Day") todayHalfDay++;
        else if (st === "On Leave") todayOnLeave++;
        else if (st === "Regularized") todayRegularized++;
        else todayAbsent++;
      });

      const effectiveTodayPresent = todayPresent + todayRegularized;
      const todayAttendanceRate = totalEmployeesCount
        ? Math.round(((todayPresent + todayLate + todayRegularized) / totalEmployeesCount) * 100)
        : 0;
      const todayPresentPercentage = totalEmployeesCount
        ? Math.round((effectiveTodayPresent / totalEmployeesCount) * 100)
        : 0;
      const todayAbsentPercentage = totalEmployeesCount
        ? Math.round((todayAbsent / totalEmployeesCount) * 100)
        : 0;
      const todayOnLeavePercentage = totalEmployeesCount
        ? Math.round((todayOnLeave / totalEmployeesCount) * 100)
        : 0;
      const todayLatePercentage = totalEmployeesCount
        ? Math.round((todayLate / totalEmployeesCount) * 100)
        : 0;

      let monthTotalRecords = 0;
      let monthTotalMinutes = 0;
      let monthTotalOvertimeMinutes = 0;
      let monthLateCount = 0;

      monthAttendancesAgg.forEach((item) => {
        monthTotalRecords += item.count;
        monthTotalMinutes += item.totalMinutes || 0;
        monthTotalOvertimeMinutes += item.totalOvertime || 0;
        const st = String(item._id || "").trim().toLowerCase();
        if (st === "late") monthLateCount += item.count;
      });

      const monthTotalHours = Math.floor(monthTotalMinutes / 60);
      const monthTotalHoursMins = monthTotalMinutes % 60;
      const monthHoursDisplay = `${monthTotalHours}h ${String(monthTotalHoursMins).padStart(2, "0")}m`;

      const monthOvertimeHours = Math.floor(monthTotalOvertimeMinutes / 60);
      const monthOvertimeMins = monthTotalOvertimeMinutes % 60;
      const monthOvertimeDisplay = `${monthOvertimeHours}h ${String(monthOvertimeMins).padStart(2, "0")}m`;

      return sendSuccessResponse(res, "Admin attendance summary retrieved successfully", {
        date: targetDate,
        formattedDate: formattedToday,
        month: monthLabel,
        today: {
          all: totalEmployeesCount,
          totalEmployees: totalEmployeesCount,
          present: effectiveTodayPresent,
          late: todayLate,
          halfDay: todayHalfDay,
          onLeave: todayOnLeave,
          absent: todayAbsent,
          regularized: todayRegularized,
          totalPercentage: totalEmployeesCount > 0 ? 100 : 0,
          presentPercentage: todayPresentPercentage,
          absentPercentage: todayAbsentPercentage,
          onLeavePercentage: todayOnLeavePercentage,
          latePercentage: todayLatePercentage,
          absentRate: todayAbsentPercentage,
          onLeaveRate: todayOnLeavePercentage,
          attendanceRate: todayAttendanceRate,
        },
        monthly: {
          month: monthLabel,
          totalRecords: monthTotalRecords,
          totalWorkHours: monthHoursDisplay,
          totalOvertimeHours: monthOvertimeDisplay,
          totalLateCount: monthLateCount,
          pendingRegularizations: pendingRegularizationsCount,
        },
      });
    } catch (error) {
      console.error("Get Admin Attendance Summary Error:", error);
      return sendErrorResponse(res, 500, "Failed to retrieve attendance summary", error);
    }
  }

  static async updateAttendanceStatusByAdmin(req, res) {
    try {
      const { id } = req.params;
      const {
        status,
        checkInTime,
        checkOutTime,
        notes,
        date,
      } = req.body;

      if (!id || !mongoose.Types.ObjectId.isValid(id)) {
        return sendBadRequestResponse(res, "Valid ID parameter is required");
      }

      const validStatuses = [
        "Present",
        "Late",
        "Half Day",
        "Absent",
        "On Leave",
        "Regularized",
      ];

      if (status && !validStatuses.includes(status)) {
        return sendBadRequestResponse(
          res,
          `Invalid status. Allowed values: ${validStatuses.join(", ")}`
        );
      }

      let attendance = await AttendanceModel.findById(id).populate({
        path: "employee",
        select: "name firstName lastName email employeeId avatarUrl",
      });

      let targetEmployee = null;

      if (!attendance) {
        targetEmployee = await UserModel.findById(id);
        if (!targetEmployee) {
          return sendNotFoundResponse(res, "Attendance record or employee not found");
        }

        const targetDate = date ? getNormalizedDateString(date) : getNormalizedDateString();
        attendance = await AttendanceModel.findOne({
          employee: targetEmployee._id,
          date: targetDate,
        });

        if (!attendance) {
          attendance = new AttendanceModel({
            employee: targetEmployee._id,
            date: targetDate,
            formattedDate: formatDisplayDate(targetDate),
            status: status || "Present",
            shift: targetEmployee.shift || null,
          });
        }
      } else {
        targetEmployee = attendance.employee;
      }

      const oldStatus = attendance.status;
      if (status) {
        attendance.status = status;
      }

      const targetDate = attendance.date;

      if (checkInTime) {
        let parsedIn;
        if (typeof checkInTime === "string" && (checkInTime.includes("AM") || checkInTime.includes("PM"))) {
          parsedIn = combineDateAndTime(targetDate, checkInTime);
          attendance.checkInTime = parsedIn;
          attendance.checkInDisplay = checkInTime;
        } else {
          parsedIn = new Date(checkInTime);
          attendance.checkInTime = parsedIn;
          attendance.checkInDisplay = formatTimeDisplay(parsedIn);
        }
      }

      if (checkOutTime) {
        let parsedOut;
        if (typeof checkOutTime === "string" && (checkOutTime.includes("AM") || checkOutTime.includes("PM"))) {
          parsedOut = combineDateAndTime(targetDate, checkOutTime);
          attendance.checkOutTime = parsedOut;
          attendance.checkOutDisplay = checkOutTime;
        } else {
          parsedOut = new Date(checkOutTime);
          attendance.checkOutTime = parsedOut;
          attendance.checkOutDisplay = formatTimeDisplay(parsedOut);
        }
      }

      if (attendance.checkInTime && attendance.checkOutTime) {
        const inDate = new Date(attendance.checkInTime);
        const outDate = new Date(attendance.checkOutTime);
        const diffMs = outDate.getTime() - inDate.getTime();
        const diffMinutes = Math.max(0, Math.floor(diffMs / (1000 * 60)));
        attendance.totalWorkMinutes = diffMinutes;
        const hrs = Math.floor(diffMinutes / 60);
        const mins = diffMinutes % 60;
        attendance.totalWorkHoursDisplay = `${hrs}h ${String(mins).padStart(2, "0")}m`;

        const reqMins = attendance.requiredWorkMinutes || 540;
        attendance.overtimeMinutes = await calculateOvertimeMinutes(diffMinutes, reqMins);
      }

      if (notes !== undefined) {
        attendance.notes = String(notes || "").trim();
      }

      attendance.isCheckInRegularized = true;

      await attendance.save();

      const populatedAttendance = await AttendanceModel.findById(attendance._id)
        .populate({
          path: "employee",
          select: "name firstName lastName email employeeId avatarUrl designation",
          populate: { path: "designation", select: "designationName" },
        })
        .populate("shift", "shiftName startTime endTime workHoursDisplay");

      const empName =
        targetEmployee?.name ||
        `${targetEmployee?.firstName || ""} ${targetEmployee?.lastName || ""}`.trim() ||
        "Employee";

      await recordAuditLog(req, {
        action: "UPDATE",
        category: "Attendance",
        description: `Admin updated attendance status from '${oldStatus}' to '${attendance.status}' for ${empName} on ${attendance.date}`,
        targetResource: "Attendance",
        diff: {
          before: `Status: ${oldStatus}`,
          after: `Status: ${attendance.status}, Notes: ${attendance.notes || "None"}`,
        },
      });

      if (targetEmployee?._id) {
        await notifyUser(targetEmployee._id, {
          title: "Attendance Status Updated",
          message: `Your attendance record for ${attendance.formattedDate || attendance.date} has been updated to '${attendance.status}' by Admin.`,
          category: "Attendance",
          type: "ATTENDANCE_STATUS_UPDATED",
          referenceId: attendance._id,
          referenceModel: "Attendance",
        });
      }

      return sendSuccessResponse(res, "Attendance status updated successfully", populatedAttendance);
    } catch (error) {
      console.error("Update Attendance Status By Admin Error:", error);
      return sendErrorResponse(res, 500, "Failed to update attendance status", error);
    }
  }
}
