import mongoose from "mongoose";
import WorkLogModel from "../model/workLog.model.js";
import AttendanceModel from "../model/attendance.model.js";
import UserModel from "../model/user.model.js";
import DepartmentModel from "../model/department.model.js";
import "../model/designation.model.js";
import ShiftModel from "../model/shift.model.js";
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
  getNormalizedDateString,
  formatDisplayDate,
  formatTimeDisplay,
  getLogicalShiftDate,
} from "./attendance.controller.js";

export const WORK_EDIT_WINDOW_MINUTES = 10;
const TEN_MINUTES_MS = WORK_EDIT_WINDOW_MINUTES * 60 * 1000;

const escapeRegex = (str = "") =>
  String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const DAY_NAMES = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
];

const getDayNameFromStr = (dateStr) => {
  if (!dateStr) return "";
  const d = new Date(`${String(dateStr).slice(0, 10)}T00:00:00`);
  if (isNaN(d.getTime())) return "";
  return DAY_NAMES[d.getDay()] || "";
};

const parseWorkDateInput = (rawDate) => {
  if (!rawDate || !String(rawDate).trim()) return null;
  const datePart = String(rawDate).trim().split("T")[0];
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(datePart)) {
    const [y, m, d] = datePart.split(/[-/]/).map((n) => parseInt(n, 10));
    if (y > 1900 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
  }
  if (/^\d{1,2}[-/]\d{1,2}[-/]\d{4}$/.test(datePart)) {
    const [p1, p2, y] = datePart.split(/[-/]/).map((n) => parseInt(n, 10));
    const day = p2 > 12 ? p2 : p1;
    const month = p2 > 12 ? p1 : p2;
    if (y > 1900 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }
  const dt = new Date(rawDate);
  if (!isNaN(dt.getTime())) {
    return getNormalizedDateString(dt);
  }
  return null;
};

const getLatestPauseTimestamp = (attendance) => {
  if (!attendance) return null;
  if (attendance.activePause?.pausedAt) {
    const dt = new Date(attendance.activePause.pausedAt);
    if (!isNaN(dt.getTime())) return dt;
  }
  if (Array.isArray(attendance.manualPauses) && attendance.manualPauses.length > 0) {
    const lastPause = attendance.manualPauses[attendance.manualPauses.length - 1];
    if (lastPause?.pausedAt && !lastPause.resumedAt) {
      const dt = new Date(lastPause.pausedAt);
      if (!isNaN(dt.getTime())) return dt;
    }
  }
  return null;
};

export const evaluateWorkWindowForAttendance = (
  attendance,
  existingWorkLog = null,
  now = new Date()
) => {
  let anchorTime = null;
  let triggerType = null;

  if (attendance?.checkOutTime) {
    anchorTime = new Date(attendance.checkOutTime);
    triggerType =
      attendance.isEarlyOutApproved || attendance.leaveRecord
        ? "TRACKER_STOPPED"
        : "SHIFT_COMPLETED";
  } else if (attendance?.checkInTime) {
    const checkInDate = new Date(attendance.checkInTime);
    const reqMins = attendance.requiredWorkMinutes || 540;
    const effectiveEarliest = attendance.earliestAllowedCheckOut
      ? new Date(attendance.earliestAllowedCheckOut)
      : new Date(checkInDate.getTime() + reqMins * 60 * 1000);

    if (now.getTime() >= effectiveEarliest.getTime()) {
      anchorTime = effectiveEarliest;
      triggerType = "SHIFT_COMPLETED";
    } else if (
      attendance.trackerStatus === "PAUSED" ||
      attendance.trackerStatus === "STOPPED"
    ) {
      const pausedAt = getLatestPauseTimestamp(attendance);
      if (pausedAt) {
        anchorTime = pausedAt;
        triggerType =
          attendance.activePause?.reason === "Shift End Time Reached"
            ? "SHIFT_COMPLETED"
            : "TRACKER_STOPPED";
      }
    }
  }

  let expiresAt = anchorTime ? new Date(anchorTime.getTime() + TEN_MINUTES_MS) : null;

  if (!expiresAt && existingWorkLog?.editExpiresAt) {
    expiresAt = new Date(existingWorkLog.editExpiresAt);
    anchorTime = existingWorkLog.windowAnchorAt
      ? new Date(existingWorkLog.windowAnchorAt)
      : anchorTime;
    triggerType = existingWorkLog.triggerType || triggerType;
  }

  const isWindowOpen = Boolean(expiresAt && now.getTime() <= expiresAt.getTime());
  const remainingSeconds = isWindowOpen
    ? Math.max(0, Math.ceil((expiresAt.getTime() - now.getTime()) / 1000))
    : 0;

  return {
    hasTriggered: Boolean(anchorTime || existingWorkLog),
    isWindowOpen,
    canSubmitWork: Boolean(anchorTime) && isWindowOpen,
    canEditWork: Boolean(expiresAt) && isWindowOpen,
    isLocked: Boolean(expiresAt) && !isWindowOpen,
    windowReason: triggerType || (existingWorkLog ? existingWorkLog.triggerType : "SHIFT_NOT_COMPLETED"),
    windowAnchorAt: anchorTime,
    windowExpiresAt: expiresAt,
    remainingSeconds,
    editWindowMinutes: WORK_EDIT_WINDOW_MINUTES,
  };
};

export const getTodayWorkStatusForEmployee = async (
  employeeId,
  targetDate = null,
  attendanceDoc = null,
  now = new Date()
) => {
  const dateStr = targetDate || getNormalizedDateString(now);
  const [attendance, workLog] = await Promise.all([
    attendanceDoc
      ? Promise.resolve(attendanceDoc)
      : AttendanceModel.findOne({ employee: employeeId, date: dateStr }).lean(),
    WorkLogModel.findOne({
      employee: employeeId,
      date: dateStr,
      isDeleted: { $ne: true },
    }).lean(),
  ]);

  const win = evaluateWorkWindowForAttendance(attendance, workLog, now);

  const formattedWorkLog = workLog
    ? formatWorkLogEntry(
        workLog,
        attendance ? new Map([[`${String(employeeId)}_${dateStr}`, attendance]]) : null,
        now,
        false
      )
    : null;

  return {
    date: dateStr,
    formattedDate: formatDisplayDate(new Date(`${dateStr}T00:00:00`)),
    hasSubmitted: Boolean(workLog),
    canSubmitWork: win.canSubmitWork,
    canEditWork: win.canEditWork,
    isWindowOpen: win.isWindowOpen,
    isLocked: win.isLocked,
    windowReason: win.windowReason,
    windowAnchorAt: win.windowAnchorAt,
    windowExpiresAt: win.windowExpiresAt,
    remainingSeconds: win.remainingSeconds,
    editWindowMinutes: win.editWindowMinutes,
    workLog: formattedWorkLog,
  };
};

const resolveEmployeeTargetDate = async (employeeId, requestedDate = null, now = new Date()) => {
  if (requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(String(requestedDate).trim())) {
    return String(requestedDate).trim();
  }
  const user = await UserModel.findById(employeeId)
    .populate("shift")
    .populate("shiftAndSchedule.shift")
    .lean();
  let activeShift = user?.shift || user?.shiftAndSchedule?.shift || null;
  if (!activeShift) {
    activeShift =
      (await ShiftModel.findOne({ isDefault: true, status: "Active" }).lean()) ||
      (await ShiftModel.findOne({ status: "Active" }).lean());
  }
  if (user?.role === "admin") {
    return getNormalizedDateString(now);
  }
  const shiftStartTime = activeShift?.startTime || "09:00 AM";
  const shiftEndTime = activeShift?.endTime || "06:00 PM";
  return getLogicalShiftDate(shiftStartTime, shiftEndTime, now);
};

const resolveEmployeeByIdentifier = async (identifier) => {
  if (!identifier || !String(identifier).trim()) return null;
  const trimmed = String(identifier).trim();
  const baseFilter = {
    role: "employee",
    isUserDeleted: { $ne: true },
  };
  if (mongoose.Types.ObjectId.isValid(trimmed)) {
    return UserModel.findOne({ ...baseFilter, _id: trimmed })
      .select("-password -otp")
      .populate("department", "departmentName")
      .populate("designation", "designationName designationTitle");
  }
  return UserModel.findOne({
    ...baseFilter,
    employeeId: new RegExp(`^${escapeRegex(trimmed)}$`, "i"),
  })
    .select("-password -otp")
    .populate("department", "departmentName")
    .populate("designation", "designationName designationTitle");
};

const formatWorkLogEntry = (doc, attendanceByEmpDate = null, now = new Date(), viewerIsAdmin = false) => {
  const plain = doc.toObject ? doc.toObject() : { ...doc };
  const empObj = plain.employee && typeof plain.employee === "object" ? plain.employee : null;
  const deptObj = plain.department && typeof plain.department === "object" ? plain.department : null;

  const empIdKey = String(empObj?._id || plain.employee || "");
  const att = attendanceByEmpDate ? attendanceByEmpDate.get(`${empIdKey}_${plain.date}`) : null;
  const win = evaluateWorkWindowForAttendance(att, plain, now);

  const empName =
    empObj?.name ||
    plain.employeeName ||
    "Employee";
  const empCode = empObj?.employeeId || plain.employeeId || "";
  const deptName =
    deptObj?.departmentName ||
    empObj?.department?.departmentName ||
    plain.departmentName ||
    "General";
  const deptId = deptObj?._id || empObj?.department?._id || plain.department || null;
  const desigName =
    empObj?.designation?.designationName ||
    empObj?.designation?.designationTitle ||
    empObj?.roleTitle ||
    plain.designation ||
    "Employee";

  const submittedAtVal = plain.submittedAt || plain.createdAt || null;
  const displayDate = plain.formattedDate || formatDisplayDate(new Date(`${plain.date}T00:00:00`));

  return {
    _id: plain._id,
    employee: empObj?._id || plain.employee,
    employeeId: empCode,
    employeeName: empName,
    avatarUrl: empObj?.avatarUrl || null,
    department: deptName,
    departmentId: deptId,
    designation: desigName,
    date: plain.date,
    formattedDate: displayDate,
    dayName: getDayNameFromStr(plain.date),
    project: plain.project || plain.projectName || "",
    description: plain.description || "",
    submittedAt: submittedAtVal,
    submittedDate: submittedAtVal ? formatDisplayDate(submittedAtVal) : displayDate,
    submittedTime: submittedAtVal ? formatTimeDisplay(submittedAtVal) : "",
    lastEditedAt: plain.lastEditedAt || null,
    lastEditedTime: plain.lastEditedAt ? formatTimeDisplay(plain.lastEditedAt) : null,
    canEdit: viewerIsAdmin ? true : win.canEditWork,
    isLocked: viewerIsAdmin ? false : win.isLocked,
    remainingEditSeconds: viewerIsAdmin ? null : win.remainingSeconds,
    status: plain.status || "Submitted",
  };
};

export class WorkLogController {
  static async submitMyWork(req, res) {
    try {
      const employeeId = req.user?._id;
      if (!employeeId) {
        return sendBadRequestResponse(res, "Authentication required");
      }

      const now = new Date();
      const { projectName, project, description = "" } = req.body || {};

      const cleanProject = String(project ?? projectName ?? "").trim();
      const cleanDescription = String(description || "").trim();

      if (!cleanProject && !cleanDescription) {
        return sendBadRequestResponse(
          res,
          "Please provide project and description."
        );
      }

      const targetDate = await resolveEmployeeTargetDate(employeeId, null, now);

      const [employeeDoc, attendance, existingWorkLog] = await Promise.all([
        UserModel.findById(employeeId)
          .select("-password -otp")
          .populate("department", "departmentName")
          .populate("designation", "designationName designationTitle"),
        AttendanceModel.findOne({ employee: employeeId, date: targetDate }),
        WorkLogModel.findOne({ employee: employeeId, date: targetDate }),
      ]);

      if (!employeeDoc) {
        return sendNotFoundResponse(res, "Employee profile not found");
      }

      const activeExisting = existingWorkLog && !existingWorkLog.isDeleted ? existingWorkLog : null;
      const win = evaluateWorkWindowForAttendance(attendance, activeExisting, now);

      if (!win.hasTriggered && !activeExisting) {
        return sendBadRequestResponse(
          res,
          "You can add daily work after your shift completes or when the tracker stops."
        );
      }

      if (!win.isWindowOpen) {
        return res.status(403).json({
          success: false,
          isWindowExpired: true,
          windowExpiresAt: win.windowExpiresAt,
          message: `The ${WORK_EDIT_WINDOW_MINUTES}-minute window after shift completion / tracker stop has expired. Please contact Admin to add or update work.`,
        });
      }

      const deptName = employeeDoc.department?.departmentName || "General";
      const desigName =
        employeeDoc.designation?.designationName ||
        employeeDoc.designation?.designationTitle ||
        employeeDoc.roleTitle ||
        "Employee";

      const formattedDate = formatDisplayDate(new Date(`${targetDate}T00:00:00`));

      let savedWork;
      let isUpdate = false;

      if (existingWorkLog) {
        isUpdate = !existingWorkLog.isDeleted;
        existingWorkLog.employeeId = employeeDoc.employeeId || "";
        existingWorkLog.employeeName = employeeDoc.name || "";
        existingWorkLog.department = employeeDoc.department?._id || null;
        existingWorkLog.departmentName = deptName;
        existingWorkLog.designation = desigName;
        existingWorkLog.attendance = attendance?._id || existingWorkLog.attendance || null;
        existingWorkLog.formattedDate = formattedDate;
        existingWorkLog.description = cleanDescription;
        existingWorkLog.projectName = cleanProject;
        existingWorkLog.triggerType = win.windowReason;
        existingWorkLog.windowAnchorAt = win.windowAnchorAt;
        existingWorkLog.editExpiresAt = win.windowExpiresAt;
        existingWorkLog.isDeleted = false;
        if (isUpdate) {
          existingWorkLog.lastEditedAt = now;
          existingWorkLog.lastEditedBy = employeeId;
          existingWorkLog.lastEditedByRole = "employee";
          existingWorkLog.status = "Updated";
        } else {
          existingWorkLog.submittedAt = now;
          existingWorkLog.addedBy = employeeId;
          existingWorkLog.addedByRole = "employee";
          existingWorkLog.status = "Submitted";
        }
        savedWork = await existingWorkLog.save();
      } else {
        savedWork = await WorkLogModel.create({
          employee: employeeId,
          employeeId: employeeDoc.employeeId || "",
          employeeName: employeeDoc.name || "",
          department: employeeDoc.department?._id || null,
          departmentName: deptName,
          designation: desigName,
          attendance: attendance?._id || null,
          date: targetDate,
          formattedDate,
          description: cleanDescription,
          projectName: cleanProject,
          triggerType: win.windowReason,
          windowAnchorAt: win.windowAnchorAt,
          editExpiresAt: win.windowExpiresAt,
          submittedAt: now,
          addedBy: employeeId,
          addedByRole: "employee",
          status: "Submitted",
        });
      }

      await recordAuditLog(req, {
        action: isUpdate ? "Updated Daily Work" : "Submitted Daily Work",
        category: "Employees",
        description: `${employeeDoc.name} ${isUpdate ? "updated" : "submitted"} daily work for ${formattedDate}`,
        targetResource: `${employeeDoc.name} (${targetDate})`,
      });

      if (!isUpdate) {
        notifyAdmins({
          title: "Daily Work Submitted",
          message: `${employeeDoc.name} (${deptName}) submitted daily work for ${formattedDate}.`,
          category: "Employees",
          type: "DAILY_WORK_SUBMITTED",
          sender: employeeId,
          referenceId: savedWork._id,
          referenceModel: "WorkLog",
        }).catch(() => {});
      }

      const attMap = attendance
        ? new Map([[`${String(employeeId)}_${targetDate}`, attendance]])
        : null;
      const formatted = formatWorkLogEntry(savedWork, attMap, now, false);

      return isUpdate
        ? sendSuccessResponse(res, "Daily work updated successfully", formatted)
        : sendCreatedResponse(res, "Daily work submitted successfully", formatted);
    } catch (error) {
      console.error("Submit My Work Error:", error);
      return sendErrorResponse(res, 500, "Failed to save daily work", error);
    }
  }

  static async updateMyWork(req, res) {
    try {
      const employeeId = req.user?._id;
      if (!employeeId) {
        return sendBadRequestResponse(res, "Authentication required");
      }

      const { id } = req.params;
      const now = new Date();
      let workLog = null;

      if (id && mongoose.Types.ObjectId.isValid(id)) {
        workLog = await WorkLogModel.findOne({
          _id: id,
          employee: employeeId,
          isDeleted: { $ne: true },
        });
      } else {
        const targetDate = await resolveEmployeeTargetDate(
          employeeId,
          req.body?.date || req.query?.date,
          now
        );
        workLog = await WorkLogModel.findOne({
          employee: employeeId,
          date: targetDate,
          isDeleted: { $ne: true },
        });
      }

      if (!workLog) {
        return sendNotFoundResponse(res, "Work log entry not found");
      }

      const attendance = await AttendanceModel.findOne({
        employee: employeeId,
        date: workLog.date,
      });

      const win = evaluateWorkWindowForAttendance(attendance, workLog, now);
      if (!win.isWindowOpen) {
        return res.status(403).json({
          success: false,
          isWindowExpired: true,
          windowExpiresAt: win.windowExpiresAt,
          message: `Edit window expired. Daily work can only be edited within ${WORK_EDIT_WINDOW_MINUTES} minutes after shift completion or tracker stop.`,
        });
      }

      const { projectName, project, description } = req.body || {};

      const incomingProj = project !== undefined ? project : projectName;
      if (incomingProj !== undefined) workLog.projectName = String(incomingProj).trim();
      if (description !== undefined) workLog.description = String(description).trim();

      if (!workLog.projectName && !workLog.description) {
        return sendBadRequestResponse(
          res,
          "Project or description cannot be empty."
        );
      }

      workLog.lastEditedAt = now;
      workLog.lastEditedBy = employeeId;
      workLog.lastEditedByRole = "employee";
      workLog.status = "Updated";
      workLog.windowAnchorAt = win.windowAnchorAt || workLog.windowAnchorAt;
      workLog.editExpiresAt = win.windowExpiresAt || workLog.editExpiresAt;

      await workLog.save();

      await recordAuditLog(req, {
        action: "Edited Daily Work",
        category: "Employees",
        description: `Employee updated daily work for ${workLog.formattedDate || workLog.date}`,
        targetResource: `${workLog.employeeName || "Employee"} (${workLog.date})`,
      });

      const attMap = attendance
        ? new Map([[`${String(employeeId)}_${workLog.date}`, attendance]])
        : null;
      return sendSuccessResponse(
        res,
        "Daily work updated successfully",
        formatWorkLogEntry(workLog, attMap, now, false)
      );
    } catch (error) {
      console.error("Update My Work Error:", error);
      return sendErrorResponse(res, 500, "Failed to update daily work", error);
    }
  }

  static async getMyWork(req, res) {
    try {
      const employeeId = req.user?._id;
      if (!employeeId) {
        return sendBadRequestResponse(res, "Authentication required");
      }

      const {
        date,
        startDate,
        endDate,
        month,
        search = "",
        page = 1,
        limit = 30,
      } = req.query;

      const filter = {
        employee: employeeId,
        isDeleted: { $ne: true },
      };

      if (date && String(date).trim()) {
        filter.date = parseWorkDateInput(date) || String(date).trim();
      } else if (startDate || endDate) {
        filter.date = {};
        if (startDate) filter.date.$gte = parseWorkDateInput(startDate) || String(startDate).trim();
        if (endDate) filter.date.$lte = parseWorkDateInput(endDate) || String(endDate).trim();
      } else if (month && /^\d{4}-\d{2}$/.test(String(month).trim())) {
        filter.date = { $regex: `^${String(month).trim()}` };
      }

      const trimmedSearch = String(search || "").trim();
      if (trimmedSearch) {
        const regex = new RegExp(escapeRegex(trimmedSearch), "i");
        filter.$or = [
          { description: regex },
          { projectName: regex },
        ];
      }

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, parseInt(limit, 10) || 30);
      const skip = (pageNum - 1) * limitNum;

      const now = new Date();
      const todayDate = await resolveEmployeeTargetDate(employeeId, null, now);

      const [workLogs, total, todayWorkStatus] = await Promise.all([
        WorkLogModel.find(filter)
          .populate("employee", "name employeeId avatarUrl roleTitle")
          .populate("department", "departmentName")
          .sort({ date: -1, updatedAt: -1 })
          .skip(skip)
          .limit(limitNum),
        WorkLogModel.countDocuments(filter),
        getTodayWorkStatusForEmployee(employeeId, todayDate, null, now),
      ]);

      const dates = workLogs.map((w) => w.date);
      const attendances = dates.length
        ? await AttendanceModel.find({
            employee: employeeId,
            date: { $in: dates },
          }).lean()
        : [];
      const attMap = new Map();
      attendances.forEach((a) => attMap.set(`${String(a.employee)}_${a.date}`, a));

      const works = workLogs.map((w) => formatWorkLogEntry(w, attMap, now, false));

      return sendSuccessResponse(res, "My daily work fetched successfully", {
        todayWorkStatus,
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
        works,
      });
    } catch (error) {
      console.error("Get My Work Error:", error);
      return sendErrorResponse(res, 500, "Failed to fetch daily work", error);
    }
  }

  static async getTodayWorkStatus(req, res) {
    try {
      const employeeId = req.user?._id;
      if (!employeeId) {
        return sendBadRequestResponse(res, "Authentication required");
      }

      const now = new Date();
      const targetDate = await resolveEmployeeTargetDate(employeeId, req.query?.date, now);
      const status = await getTodayWorkStatusForEmployee(employeeId, targetDate, null, now);

      return sendSuccessResponse(res, "Today's work window status fetched", status);
    } catch (error) {
      console.error("Get Today Work Status Error:", error);
      return sendErrorResponse(res, 500, "Failed to fetch today work status", error);
    }
  }

  static async getAllWorkAdmin(req, res) {
    try {
      const {
        department,
        departmentId,
        date,
        startDate,
        endDate,
        month,
        employee,
        employeeId,
        search = "",
        page = 1,
        limit = 20,
      } = req.query;

      const filter = { isDeleted: { $ne: true } };

      const rawDept = String(departmentId || department || "").trim();
      if (rawDept && rawDept.toLowerCase() !== "all") {
        if (mongoose.Types.ObjectId.isValid(rawDept)) {
          filter.department = new mongoose.Types.ObjectId(rawDept);
        } else {
          const foundDept = await DepartmentModel.findOne({
            departmentName: new RegExp(`^${escapeRegex(rawDept)}$`, "i"),
            isDeleted: false,
          })
            .select("_id departmentName")
            .lean();
          if (foundDept) {
            filter.department = foundDept._id;
          } else {
            filter.departmentName = new RegExp(`^${escapeRegex(rawDept)}$`, "i");
          }
        }
      }

      const rawEmp = String(employeeId || employee || "").trim();
      if (rawEmp && rawEmp.toLowerCase() !== "all") {
        if (mongoose.Types.ObjectId.isValid(rawEmp)) {
          filter.employee = new mongoose.Types.ObjectId(rawEmp);
        } else {
          const empRegex = new RegExp(`^${escapeRegex(rawEmp)}$`, "i");
          const matchedUsers = await UserModel.find({
            role: "employee",
            isUserDeleted: { $ne: true },
            $or: [{ employeeId: empRegex }, { name: empRegex }],
          })
            .select("_id")
            .lean();
          if (matchedUsers.length === 1) {
            filter.employee = matchedUsers[0]._id;
          } else if (matchedUsers.length > 1) {
            filter.employee = { $in: matchedUsers.map((u) => u._id) };
          } else {
            filter.$or = [{ employeeId: empRegex }, { employeeName: empRegex }];
          }
        }
      }

      const todayDate = getNormalizedDateString();
      const rawDate = date !== undefined && date !== null ? String(date).trim() : "";
      if (rawDate) {
        if (rawDate.toLowerCase() !== "all") {
          filter.date = parseWorkDateInput(rawDate) || rawDate;
        }
      } else if (startDate || endDate) {
        filter.date = {};
        if (startDate) filter.date.$gte = parseWorkDateInput(startDate) || String(startDate).trim();
        if (endDate) filter.date.$lte = parseWorkDateInput(endDate) || String(endDate).trim();
      } else if (month && /^\d{4}-\d{2}$/.test(String(month).trim())) {
        filter.date = { $regex: `^${String(month).trim()}` };
      } else {
        filter.date = todayDate;
      }

      const trimmedSearch = String(search || "").trim();
      if (trimmedSearch) {
        const regex = new RegExp(escapeRegex(trimmedSearch), "i");
        const searchOr = [
          { employeeName: regex },
          { employeeId: regex },
          { departmentName: regex },
          { description: regex },
          { projectName: regex },
        ];
        if (filter.$or) {
          filter.$and = [{ $or: filter.$or }, { $or: searchOr }];
          delete filter.$or;
        } else {
          filter.$or = searchOr;
        }
      }

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, parseInt(limit, 10) || 20);
      const skip = (pageNum - 1) * limitNum;

      const [matchedLogs, total] = await Promise.all([
        WorkLogModel.find(filter)
          .populate("employee", "name employeeId avatarUrl department designation roleTitle")
          .populate("department", "departmentName")
          .sort({ date: -1, departmentName: 1, employeeName: 1, updatedAt: -1 }),
        WorkLogModel.countDocuments(filter),
      ]);

      const now = new Date();
      const allFormatted = matchedLogs.map((w) => formatWorkLogEntry(w, null, now, true));
      const paginatedWorks = allFormatted.slice(skip, skip + limitNum);

      const deptMap = new Map();
      const uniqueEmployeeSet = new Set();

      allFormatted.forEach((item) => {
        uniqueEmployeeSet.add(String(item.employee));

        const deptKey = item.departmentId ? String(item.departmentId) : item.department;
        if (!deptMap.has(deptKey)) {
          deptMap.set(deptKey, {
            departmentId: item.departmentId || null,
            departmentName: item.department || "General",
            employeeIds: new Set(),
            workCount: 0,
            works: [],
          });
        }
        const grp = deptMap.get(deptKey);
        grp.employeeIds.add(String(item.employee));
        grp.workCount += 1;
        grp.works.push(item);
      });

      const departmentWise = Array.from(deptMap.values())
        .map((g) => ({
          departmentId: g.departmentId,
          departmentName: g.departmentName,
          employeeCount: g.employeeIds.size,
          workCount: g.workCount,
          works: g.works,
        }))
        .sort((a, b) => a.departmentName.localeCompare(b.departmentName));

      return sendSuccessResponse(res, "All employees daily work fetched successfully", {
        date: typeof filter.date === "string" ? filter.date : null,
        summary: {
          totalEntries: total,
          totalEmployeesWithWork: uniqueEmployeeSet.size,
          departmentsCount: departmentWise.length,
        },
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
        departmentWise,
        works: paginatedWorks,
      });
    } catch (error) {
      console.error("Admin Get All Work Error:", error);
      return sendErrorResponse(res, 500, "Failed to fetch all employees work", error);
    }
  }

  static async adminAddWork(req, res) {
    try {
      const {
        employeeId,
        employee: employeeBodyId,
        projectName,
        project,
        description = "",
        date,
      } = req.body || {};

      const targetIdentifier = employeeBodyId || employeeId;
      if (!targetIdentifier) {
        return sendBadRequestResponse(res, "Employee is required");
      }

      const employeeDoc = await resolveEmployeeByIdentifier(targetIdentifier);
      if (!employeeDoc) {
        return sendNotFoundResponse(res, "Employee not found");
      }

      const todayStr = getNormalizedDateString();
      let targetDate = todayStr;
      if (date !== undefined && date !== null && String(date).trim() !== "") {
        const parsedDate = parseWorkDateInput(date);
        if (!parsedDate) {
          return sendBadRequestResponse(res, "Invalid date format");
        }
        if (parsedDate > todayStr) {
          return sendBadRequestResponse(res, "Future dates are not allowed. Maximum date is today.");
        }
        targetDate = parsedDate;
      }

      const cleanProject = String(project ?? projectName ?? "").trim();
      const cleanDescription = String(description || "").trim();

      if (!cleanProject && !cleanDescription) {
        return sendBadRequestResponse(
          res,
          "Please provide project and description."
        );
      }

      const [attendance, existingWorkLog] = await Promise.all([
        AttendanceModel.findOne({ employee: employeeDoc._id, date: targetDate }),
        WorkLogModel.findOne({ employee: employeeDoc._id, date: targetDate }),
      ]);

      const deptName = employeeDoc.department?.departmentName || "General";
      const desigName =
        employeeDoc.designation?.designationName ||
        employeeDoc.designation?.designationTitle ||
        employeeDoc.roleTitle ||
        "Employee";
      const formattedDate = formatDisplayDate(new Date(`${targetDate}T00:00:00`));
      const now = new Date();

      let savedWork;
      const wasExistingActive = Boolean(existingWorkLog && !existingWorkLog.isDeleted);

      if (existingWorkLog) {
        existingWorkLog.employeeId = employeeDoc.employeeId || "";
        existingWorkLog.employeeName = employeeDoc.name || "";
        existingWorkLog.department = employeeDoc.department?._id || null;
        existingWorkLog.departmentName = deptName;
        existingWorkLog.designation = desigName;
        existingWorkLog.attendance = attendance?._id || existingWorkLog.attendance || null;
        existingWorkLog.formattedDate = formattedDate;
        existingWorkLog.description = cleanDescription;
        existingWorkLog.projectName = cleanProject;
        existingWorkLog.isDeleted = false;
        if (wasExistingActive) {
          existingWorkLog.lastEditedAt = now;
          existingWorkLog.lastEditedBy = req.user?._id || null;
          existingWorkLog.lastEditedByRole = "admin";
          existingWorkLog.status = "Admin Updated";
        } else {
          existingWorkLog.triggerType = "ADMIN_ENTRY";
          existingWorkLog.submittedAt = now;
          existingWorkLog.addedBy = req.user?._id || null;
          existingWorkLog.addedByRole = "admin";
          existingWorkLog.status = "Admin Added";
        }
        savedWork = await existingWorkLog.save();
      } else {
        savedWork = await WorkLogModel.create({
          employee: employeeDoc._id,
          employeeId: employeeDoc.employeeId || "",
          employeeName: employeeDoc.name || "",
          department: employeeDoc.department?._id || null,
          departmentName: deptName,
          designation: desigName,
          attendance: attendance?._id || null,
          date: targetDate,
          formattedDate,
          description: cleanDescription,
          projectName: cleanProject,
          triggerType: "ADMIN_ENTRY",
          submittedAt: now,
          addedBy: req.user?._id || null,
          addedByRole: "admin",
          status: "Admin Added",
        });
      }

      await recordAuditLog(req, {
        action: wasExistingActive ? "Admin Updated Employee Work" : "Admin Added Employee Work",
        category: "Employees",
        description: `Admin ${wasExistingActive ? "updated" : "added"} daily work for ${employeeDoc.name} (${formattedDate})`,
        targetResource: `${employeeDoc.name} (${targetDate})`,
      });

      notifyUser(employeeDoc._id, {
        title: wasExistingActive ? "Daily Work Updated by Admin" : "Daily Work Added by Admin",
        message: `Admin ${wasExistingActive ? "updated" : "added"} your work entry for ${formattedDate}.`,
        category: "Employees",
        type: "ADMIN_WORK_LOG",
        sender: req.user?._id || null,
        referenceId: savedWork._id,
        referenceModel: "WorkLog",
      }).catch(() => {});

      const populated = await WorkLogModel.findById(savedWork._id)
        .populate("employee", "name employeeId avatarUrl roleTitle")
        .populate("department", "departmentName");

      return wasExistingActive
        ? sendSuccessResponse(res, "Employee work updated successfully", formatWorkLogEntry(populated, null, now, true))
        : sendCreatedResponse(res, "Employee work added successfully", formatWorkLogEntry(populated, null, now, true));
    } catch (error) {
      console.error("Admin Add Work Error:", error);
      return sendErrorResponse(res, 500, "Failed to add employee work", error);
    }
  }

  static async adminEditWork(req, res) {
    try {
      const { id } = req.params || {};
      const {
        employeeId,
        employee: employeeBodyId,
        projectName,
        project,
        description,
        date,
      } = req.body || {};

      const todayStr = getNormalizedDateString();
      let workLog = null;
      if (id && mongoose.Types.ObjectId.isValid(id)) {
        workLog = await WorkLogModel.findOne({ _id: id, isDeleted: { $ne: true } });
      } else if (employeeId || employeeBodyId) {
        const employeeDoc = await resolveEmployeeByIdentifier(employeeId || employeeBodyId);
        if (employeeDoc) {
          const targetDate = (date && parseWorkDateInput(date)) || todayStr;
          workLog = await WorkLogModel.findOne({
            employee: employeeDoc._id,
            date: targetDate,
            isDeleted: { $ne: true },
          });
        }
      }

      if (!workLog) {
        return sendNotFoundResponse(res, "Work log entry not found");
      }

      if (employeeBodyId || employeeId) {
        const targetEmp = await resolveEmployeeByIdentifier(employeeBodyId || employeeId);
        if (!targetEmp) {
          return sendNotFoundResponse(res, "Employee not found");
        }
        if (String(targetEmp._id) !== String(workLog.employee)) {
          const checkDate = (date && parseWorkDateInput(date)) || workLog.date;
          const empConflict = await WorkLogModel.findOne({
            employee: targetEmp._id,
            date: checkDate,
            _id: { $ne: workLog._id },
            isDeleted: { $ne: true },
          });
          if (empConflict) {
            return res.status(409).json({
              success: false,
              message: `Work log already exists for this employee on ${checkDate}.`,
            });
          }
          workLog.employee = targetEmp._id;
          workLog.employeeId = targetEmp.employeeId || "";
          workLog.employeeName = targetEmp.name || "";
          workLog.department = targetEmp.department?._id || null;
          workLog.departmentName = targetEmp.department?.departmentName || "General";
          workLog.designation =
            targetEmp.designation?.designationName ||
            targetEmp.designation?.designationTitle ||
            targetEmp.roleTitle ||
            "Employee";
        }
      }

      if (date !== undefined && date !== null && String(date).trim() !== "" && id && mongoose.Types.ObjectId.isValid(id)) {
        const parsedEditDate = parseWorkDateInput(date);
        if (!parsedEditDate) {
          return sendBadRequestResponse(res, "Invalid date format");
        }
        if (parsedEditDate > todayStr) {
          return sendBadRequestResponse(res, "Future dates are not allowed. Maximum date is today.");
        }
        if (parsedEditDate !== workLog.date) {
          const conflict = await WorkLogModel.findOne({
            employee: workLog.employee,
            date: parsedEditDate,
            _id: { $ne: workLog._id },
            isDeleted: { $ne: true },
          });
          if (conflict) {
            return res.status(409).json({
              success: false,
              message: `Work log already exists for this employee on ${parsedEditDate}.`,
            });
          }
          workLog.date = parsedEditDate;
          workLog.formattedDate = formatDisplayDate(new Date(`${parsedEditDate}T00:00:00`));
        }
      }

      const incomingProj = project !== undefined ? project : projectName;
      if (incomingProj !== undefined) workLog.projectName = String(incomingProj).trim();
      if (description !== undefined) workLog.description = String(description).trim();

      if (!workLog.projectName && !workLog.description) {
        return sendBadRequestResponse(
          res,
          "Project or description cannot be empty."
        );
      }

      const now = new Date();
      workLog.lastEditedAt = now;
      workLog.lastEditedBy = req.user?._id || null;
      workLog.lastEditedByRole = "admin";
      workLog.status = "Admin Updated";

      await workLog.save();

      await recordAuditLog(req, {
        action: "Admin Edited Employee Work",
        category: "Employees",
        description: `Admin edited daily work for ${workLog.employeeName} (${workLog.formattedDate || workLog.date})`,
        targetResource: `${workLog.employeeName || "Employee"} (${workLog.date})`,
      });

      notifyUser(workLog.employee, {
        title: "Daily Work Updated by Admin",
        message: `Admin updated your work log for ${workLog.formattedDate || workLog.date}.`,
        category: "Employees",
        type: "ADMIN_WORK_LOG",
        sender: req.user?._id || null,
        referenceId: workLog._id,
        referenceModel: "WorkLog",
      }).catch(() => {});

      const populated = await WorkLogModel.findById(workLog._id)
        .populate("employee", "name employeeId avatarUrl roleTitle")
        .populate("department", "departmentName");

      return sendSuccessResponse(
        res,
        "Employee work updated successfully",
        formatWorkLogEntry(populated, null, now, true)
      );
    } catch (error) {
      console.error("Admin Edit Work Error:", error);
      return sendErrorResponse(res, 500, "Failed to update employee work", error);
    }
  }

  static async adminDeleteWork(req, res) {
    try {
      const { id } = req.params;
      if (!id || !mongoose.Types.ObjectId.isValid(id)) {
        return sendBadRequestResponse(res, "Valid work log ID is required");
      }

      const workLog = await WorkLogModel.findById(id);
      if (!workLog) {
        return sendNotFoundResponse(res, "Work log entry not found");
      }

      await WorkLogModel.deleteOne({ _id: workLog._id });

      await recordAuditLog(req, {
        action: "Deleted Employee Work Log",
        category: "Employees",
        description: `Admin deleted work log for ${workLog.employeeName} (${workLog.formattedDate || workLog.date})`,
        targetResource: `${workLog.employeeName || "Employee"} (${workLog.date})`,
      });

      return sendSuccessResponse(res, "Employee work deleted successfully");
    } catch (error) {
      console.error("Admin Delete Work Error:", error);
      return sendErrorResponse(res, 500, "Failed to delete employee work", error);
    }
  }

  static async adminTriggerWorkWindowForTest(req, res) {
    try {
      const { employeeId, employee: employeeBodyId, mode = "open", date } = req.body || {};
      const targetIdentifier = employeeId || employeeBodyId;
      if (!targetIdentifier) {
        return sendBadRequestResponse(res, "Employee is required");
      }

      const employeeDoc = await resolveEmployeeByIdentifier(targetIdentifier);
      if (!employeeDoc) {
        return sendNotFoundResponse(res, "Employee not found");
      }

      const now = new Date();
      const normalizedMode = String(mode || "open").trim().toLowerCase();
      if (!["open", "expire"].includes(normalizedMode)) {
        return sendBadRequestResponse(res, "Invalid mode. Use 'open' or 'expire'.");
      }

      const anchorTime =
        normalizedMode === "expire"
          ? new Date(now.getTime() - (WORK_EDIT_WINDOW_MINUTES + 1) * 60 * 1000)
          : now;
      const expiresAt = new Date(anchorTime.getTime() + TEN_MINUTES_MS);
      const parsedReqDate = date ? parseWorkDateInput(date) : null;
      const targetDate = await resolveEmployeeTargetDate(employeeDoc._id, parsedReqDate, now);
      const formattedDate = formatDisplayDate(new Date(`${targetDate}T00:00:00`));
      const anchorDisplay = formatTimeDisplay(anchorTime);

      let attendance = await AttendanceModel.findOne({
        employee: employeeDoc._id,
        date: targetDate,
      });

      const checkInFallback = new Date(anchorTime.getTime() - 4 * 60 * 60 * 1000);
      if (!attendance) {
        attendance = await AttendanceModel.create({
          employee: employeeDoc._id,
          date: targetDate,
          formattedDate,
          checkInTime: checkInFallback,
          checkInDisplay: formatTimeDisplay(checkInFallback),
          checkOutTime: null,
          checkOutDisplay: null,
          status: "Present",
          trackerStatus: "PAUSED",
          activePause: {
            pausedAt: anchorTime,
            pausedAtDisplay: anchorDisplay,
            reason: `Test Work Window (${normalizedMode})`,
          },
          manualPauses: [
            {
              pausedAt: anchorTime,
              pausedAtDisplay: anchorDisplay,
              resumedAt: null,
              resumedAtDisplay: null,
              durationMinutes: 0,
              reason: `Test Work Window (${normalizedMode})`,
            },
          ],
        });
      } else {
        if (!attendance.checkInTime) {
          attendance.checkInTime = checkInFallback;
          attendance.checkInDisplay = formatTimeDisplay(checkInFallback);
        }
        attendance.checkOutTime = null;
        attendance.checkOutDisplay = null;
        attendance.trackerStatus = "PAUSED";
        attendance.activePause = {
          pausedAt: anchorTime,
          pausedAtDisplay: anchorDisplay,
          reason: `Test Work Window (${normalizedMode})`,
        };
        if (!Array.isArray(attendance.manualPauses)) {
          attendance.manualPauses = [];
        }
        attendance.manualPauses.push({
          pausedAt: anchorTime,
          pausedAtDisplay: anchorDisplay,
          resumedAt: null,
          resumedAtDisplay: null,
          durationMinutes: 0,
          reason: `Test Work Window (${normalizedMode})`,
        });
        await attendance.save();
      }

      const existingWorkLog = await WorkLogModel.findOne({
        employee: employeeDoc._id,
        date: targetDate,
        isDeleted: { $ne: true },
      });
      if (existingWorkLog) {
        existingWorkLog.triggerType = "TRACKER_STOPPED";
        existingWorkLog.windowAnchorAt = anchorTime;
        existingWorkLog.editExpiresAt = expiresAt;
        await existingWorkLog.save();
      }

      const todayWorkStatus = await getTodayWorkStatusForEmployee(
        employeeDoc._id,
        targetDate,
        attendance,
        now
      );

      return sendSuccessResponse(
        res,
        normalizedMode === "expire"
          ? `Work edit window expired for testing (${employeeDoc.name}).`
          : `10-minute work window opened for testing (${employeeDoc.name}).`,
        {
          employee: {
            _id: employeeDoc._id,
            employeeId: employeeDoc.employeeId || "",
            name: employeeDoc.name,
          },
          mode: normalizedMode,
          date: targetDate,
          todayWorkStatus,
        }
      );
    } catch (error) {
      console.error("Admin Trigger Work Window Test Error:", error);
      return sendErrorResponse(res, 500, "Failed to update work window for testing", error);
    }
  }
}
