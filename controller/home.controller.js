import UserModel from "../model/user.model.js";
import AttendanceModel from "../model/attendance.model.js";
import LeaveModel from "../model/leave.model.js";
import "../model/leaveType.model.js";
import AttendanceRegularizationModel from "../model/attendanceRegularization.model.js";
import PayrollRunModel from "../model/payrollRun.model.js";
import DocumentModel from "../model/document.model.js";
import DepartmentModel from "../model/department.model.js";
import "../model/designation.model.js";
import {
  sendSuccessResponse,
  sendErrorResponse,
  sendBadRequestResponse,
} from "../utils/Response.utils.js";

const DAY_NAMES_SUN_FIRST = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sept", "Oct", "Nov", "Dec",
];
const MONTH_FULL = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const getNormalizedDateString = (inputDate) => {
  const d = inputDate ? new Date(inputDate) : new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const formatCompactINR = (amount) => {
  const num = Number(amount) || 0;
  if (num >= 10000000) {
    return `${(num / 10000000).toFixed(1).replace(/\.0$/, "")}Cr`;
  }
  if (num >= 100000) {
    return `${(num / 100000).toFixed(1).replace(/\.0$/, "")}L`;
  }
  if (num >= 1000) {
    return `${(num / 1000).toFixed(1).replace(/\.0$/, "")}K`;
  }
  return `₹${num.toLocaleString("en-IN")}`;
};

const getInitials = (name = "") =>
  String(name || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0].toUpperCase())
    .join("") || "E";

const extractDobMonthDay = (dobStr) => {
  if (!dobStr || typeof dobStr !== "string") return null;
  const raw = dobStr.trim().split("T")[0];
  let m = null;
  let d = null;

  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(raw)) {
    const parts = raw.split(/[-/]/);
    m = parseInt(parts[1], 10);
    d = parseInt(parts[2], 10);
  } else if (/^\d{1,2}[-/]\d{1,2}[-/]\d{4}$/.test(raw)) {
    const parts = raw.split(/[-/]/);
    const p1 = parseInt(parts[0], 10);
    const p2 = parseInt(parts[1], 10);
    if (p2 > 12) {
      m = p1;
      d = p2;
    } else {
      d = p1;
      m = p2;
    }
  } else {
    const dt = new Date(dobStr);
    if (!isNaN(dt.getTime())) {
      m = dt.getMonth() + 1;
      d = dt.getDate();
    }
  }

  if (!m || !d || m < 1 || m > 12 || d < 1 || d > 31) return null;
  return { month: m, day: d };
};

const buildDateListForAttendance = (periodRaw, customStart, customEnd) => {
  const period = String(periodRaw || "this_week").trim().toLowerCase().replace(/-/g, "_");
  const now = new Date();
  now.setHours(0, 0, 0, 0);

  let startDate;
  let endDate;
  let mode = "this_week";

  if (period === "custom" && customStart && customEnd) {
    startDate = new Date(`${String(customStart).slice(0, 10)}T00:00:00`);
    endDate = new Date(`${String(customEnd).slice(0, 10)}T00:00:00`);
    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime()) || startDate > endDate) {
      return { error: "End date must be on or after start date.", days: [], mode: "custom" };
    }
    const totalDays = Math.round((endDate - startDate) / (1000 * 60 * 60 * 24)) + 1;
    if (totalDays > 62) {
      return { error: "Custom date range cannot exceed 62 days.", days: [], mode: "custom" };
    }
    mode = "custom";
  } else {
    const currentDay = now.getDay();
    const diffToMonday = (currentDay === 0 ? -6 : 1) - currentDay;
    startDate = new Date(now);
    startDate.setDate(now.getDate() + diffToMonday + (period === "last_week" ? -7 : 0));
    endDate = new Date(startDate);
    endDate.setDate(startDate.getDate() + 6);
    mode = period === "last_week" ? "last_week" : "this_week";
  }

  const days = [];
  for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 1)) {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const dayNum = String(d.getDate()).padStart(2, "0");
    const dateStr = `${year}-${month}-${dayNum}`;
    const shortLabel = `${d.getDate()} ${MONTH_SHORT[d.getMonth()]}`;
    const weekdayName = DAY_NAMES_SUN_FIRST[d.getDay()];

    days.push({
      name: mode === "custom" ? shortLabel : weekdayName,
      day: weekdayName,
      date: dateStr,
      formattedDate: `${dayNum} ${MONTH_SHORT[d.getMonth()]}`,
    });
  }

  return { error: null, days, mode };
};

export class HomeController {
  static async getHomeDashboard(req, res) {
    try {
      const {
        statsPeriod = "this_month",
        attendancePeriod = "this_week",
        startDate,
        endDate,
        customStart,
        customEnd,
        year,
        todayFilter = "all",
      } = req.query;

      const now = new Date();
      const todayStr = getNormalizedDateString(now);
      const targetYear = year && !isNaN(Number(year)) ? Number(year) : now.getFullYear();
      const currentMonthIdx = now.getMonth();
      const currentCycleName = `${MONTH_FULL[currentMonthIdx]} ${targetYear}`;
      const todayMonth = now.getMonth() + 1;
      const todayDay = now.getDate();

      const rangeResult = buildDateListForAttendance(
        attendancePeriod,
        startDate || customStart,
        endDate || customEnd
      );
      if (rangeResult.error) {
        return sendBadRequestResponse(res, rangeResult.error);
      }
      const weekDays = rangeResult.days;
      const dateList = weekDays.map((w) => w.date);

      const hour = now.getHours();
      let greeting = "Good Morning";
      if (hour >= 12 && hour < 17) {
        greeting = "Good Afternoon";
      } else if (hour >= 17) {
        greeting = "Good Evening";
      }

      const userName =
        req.user?.name ||
        `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() ||
        "Admin";

      const heroBanner = {
        greeting,
        userName,
        role: req.user?.role || "Admin",
        subtitle: "Welcome back! Here's what's happening today.",
        buttonText: "View Reports",
        buttonAction: "/reports",
      };

      const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

      const [
        activeEmployees,
        allDepartments,
        todayAttendanceRecords,
        rangeAttendanceRecords,
        approvedLeavesInWindow,
        allYearRuns,
        draftOrReadyRuns,
        pendingLeavesCount,
        urgentLeavesCount,
        pendingAttendanceCount,
        pendingDocsCount,
      ] = await Promise.all([
        UserModel.find({
          role: "employee",
          isUserDeleted: { $ne: true },
          employeeStatus: { $ne: "Terminated" },
        })
          .select("name firstName lastName employeeId avatarUrl salary salaryDetails department designation roleTitle employeeStatus dateOfBirth")
          .populate("department", "departmentName")
          .populate("designation", "designationName designationTitle")
          .lean(),
        DepartmentModel.find({ isDeleted: false })
          .select("_id departmentName")
          .sort({ departmentName: 1 })
          .lean(),
        AttendanceModel.find({ date: todayStr }).select("employee status").lean(),
        AttendanceModel.find({
          date: { $gte: dateList[0], $lte: dateList[dateList.length - 1] },
        })
          .select("employee date status")
          .lean(),
        LeaveModel.find({
          status: "Approved",
          isDeleted: { $ne: true },
          fromDate: { $lte: dateList[dateList.length - 1] > todayStr ? dateList[dateList.length - 1] : todayStr },
          toDate: { $gte: dateList[0] < todayStr ? dateList[0] : todayStr },
        })
          .populate("leaveType", "leaveTypeName")
          .lean(),
        PayrollRunModel.find({ year: targetYear })
          .sort({ department: 1, updatedAt: -1, createdAt: -1 })
          .lean(),
        PayrollRunModel.find({ status: { $in: ["Draft", "Ready"] } })
          .sort({ createdAt: -1 })
          .lean(),
        LeaveModel.countDocuments({ status: "Pending", isDeleted: { $ne: true } }),
        LeaveModel.countDocuments({
          status: "Pending",
          isDeleted: { $ne: true },
          createdAt: { $lte: twentyFourHoursAgo },
        }),
        AttendanceRegularizationModel.countDocuments({ status: "Pending" }),
        DocumentModel.countDocuments({ status: "Pending" }),
      ]);

      const activeEmpById = new Map();
      activeEmployees.forEach((emp) => activeEmpById.set(String(emp._id), emp));
      const totalEmployeesCount = activeEmployees.length;

      const todayPresentSet = new Set();
      const todayExplicitAbsentSet = new Set();
      (todayAttendanceRecords || []).forEach((att) => {
        const empIdStr = String(att.employee);
        if (!activeEmpById.has(empIdStr)) return;
        if (["Present", "Late", "Regularized", "Half Day"].includes(att.status)) {
          todayPresentSet.add(empIdStr);
        } else if (att.status === "Absent") {
          todayExplicitAbsentSet.add(empIdStr);
        }
      });

      const todayLeaveMap = new Map();
      (approvedLeavesInWindow || []).forEach((lv) => {
        const empIdStr = String(lv.employee);
        if (!activeEmpById.has(empIdStr)) return;
        if (lv.fromDate <= todayStr && lv.toDate >= todayStr) {
          todayLeaveMap.set(empIdStr, lv);
        }
      });

      const todayPresentCount = todayPresentSet.size;
      const todayOnLeaveCount = Array.from(todayLeaveMap.keys()).filter(
        (id) => !todayPresentSet.has(id)
      ).length;
      const todayAbsentCount = Math.max(
        0,
        totalEmployeesCount - todayPresentCount - todayOnLeaveCount
      );

      const completedRuns = (allYearRuns || []).filter((r) => r.status === "Completed");
      const currentCycleCompletedRuns = completedRuns.filter(
        (r) => String(r.cycle || "").toLowerCase() === currentCycleName.toLowerCase()
      );
      const primaryCurrentCompletedRun =
        currentCycleCompletedRuns.find((r) => !r.department) ||
        currentCycleCompletedRuns[0] ||
        completedRuns.find((r) => !r.department) ||
        completedRuns[0] ||
        null;

      const totalMonthlyPayrollGross = activeEmployees.reduce(
        (sum, emp) => sum + (Number(emp.salary) > 0 ? Number(emp.salary) : 0),
        0
      );

      const paidInCurrentCycleIds = new Set();
      currentCycleCompletedRuns.forEach((r) => {
        (r.payslips || []).forEach((p) => paidInCurrentCycleIds.add(String(p.employee)));
      });

      const unexecutedMonthlySalary = activeEmployees
        .filter((emp) => !paidInCurrentCycleIds.has(String(emp._id)))
        .reduce((sum, emp) => sum + (Number(emp.salary) > 0 ? Number(emp.salary) : 0), 0);

      const draftPendingAmount = (draftOrReadyRuns || []).reduce(
        (sum, r) => sum + (Number(r.netDisbursement) || 0),
        0
      );

      const totalPayrollAmount = primaryCurrentCompletedRun
        ? Number(primaryCurrentCompletedRun.netDisbursement || primaryCurrentCompletedRun.grossTotal || 0)
        : totalMonthlyPayrollGross;
      const pendingSalaryAmount = draftPendingAmount > 0 ? draftPendingAmount : unexecutedMonthlySalary;
      const combinedPayrollRef = totalPayrollAmount + pendingSalaryAmount;

      const pct = (part, whole) => (whole > 0 ? Math.min(100, Math.round((part / whole) * 100)) : 0);

      const quickStats = [
        {
          key: "total_employees",
          label: "Total Employee",
          value: totalEmployeesCount,
          formattedValue: String(totalEmployeesCount),
          compactValue: String(totalEmployeesCount),
          progress: totalEmployeesCount > 0 ? 100 : 0,
          icon: "users",
          color: "#1B5B65",
        },
        {
          key: "present_today",
          label: "Present Today",
          value: todayPresentCount,
          formattedValue: String(todayPresentCount),
          compactValue: String(todayPresentCount),
          progress: pct(todayPresentCount, totalEmployeesCount),
          icon: "user-check",
          color: "#4F8F58",
        },
        {
          key: "absent_today",
          label: "Absent Today",
          value: todayAbsentCount,
          formattedValue: String(todayAbsentCount),
          compactValue: String(todayAbsentCount),
          progress: pct(todayAbsentCount, totalEmployeesCount),
          icon: "user-x",
          color: "#D04B4B",
        },
        {
          key: "on_leave",
          label: "On Leave",
          value: todayOnLeaveCount,
          formattedValue: String(todayOnLeaveCount),
          compactValue: String(todayOnLeaveCount),
          progress: pct(todayOnLeaveCount, totalEmployeesCount),
          icon: "user-minus",
          color: "#CC891E",
        },
        {
          key: "total_payroll",
          label: "Total Payroll",
          value: totalPayrollAmount,
          formattedValue: `₹${Number(totalPayrollAmount).toLocaleString("en-IN")}`,
          compactValue: formatCompactINR(totalPayrollAmount),
          progress: pct(totalPayrollAmount, combinedPayrollRef),
          icon: "dollar-sign",
          color: "#217194",
        },
        {
          key: "pending_salary",
          label: "Pending Salary",
          value: pendingSalaryAmount,
          formattedValue: `₹${Number(pendingSalaryAmount).toLocaleString("en-IN")}`,
          compactValue: formatCompactINR(pendingSalaryAmount),
          progress: pct(pendingSalaryAmount, combinedPayrollRef),
          icon: "clock",
          color: "#7A826E",
        },
      ];

      const attendanceChartData = weekDays.map((w) => {
        if (w.date > todayStr) {
          return {
            name: w.name,
            day: w.day,
            date: w.date,
            formattedDate: w.formattedDate,
            present: 0,
            absent: 0,
            leave: 0,
            Present: 0,
            Absent: 0,
            Leave: 0,
          };
        }

        const presentIds = new Set();
        (rangeAttendanceRecords || []).forEach((r) => {
          if (
            r.date === w.date &&
            ["Present", "Late", "Regularized", "Half Day"].includes(r.status)
          ) {
            presentIds.add(String(r.employee));
          }
        });

        const leaveIds = new Set();
        (approvedLeavesInWindow || []).forEach((l) => {
          if (l.fromDate <= w.date && l.toDate >= w.date && !presentIds.has(String(l.employee))) {
            leaveIds.add(String(l.employee));
          }
        });

        const presentCount = presentIds.size;
        const leaveCount = leaveIds.size;
        const absentCount = Math.max(0, totalEmployeesCount - presentCount - leaveCount);

        return {
          name: w.name,
          day: w.day,
          date: w.date,
          formattedDate: w.formattedDate,
          present: presentCount,
          absent: absentCount,
          leave: leaveCount,
          Present: presentCount,
          Absent: absentCount,
          Leave: leaveCount,
        };
      });

      const attendanceOverview = {
        title: "Attendance Overview",
        selectedPeriod:
          rangeResult.mode === "custom"
            ? "Custom"
            : rangeResult.mode === "last_week"
              ? "Last Week"
              : "This Week",
        periodOptions: ["This Week", "Last Week", "Custom"],
        startDate: dateList[0] || null,
        endDate: dateList[dateList.length - 1] || null,
        legends: [
          { label: "Present", key: "Present" },
          { label: "Absent", key: "Absent" },
          { label: "Leave", key: "Leave" },
        ],
        chartData: attendanceChartData,
      };

      const monthIdxByName = new Map();
      MONTH_FULL.forEach((m, i) => monthIdxByName.set(m.toLowerCase(), i));
      const runsByMonthIdx = new Map();

      (allYearRuns || []).forEach((r) => {
        const mIdx = monthIdxByName.get(String(r.month || "").trim().toLowerCase());
        if (mIdx === undefined) return;
        const existing = runsByMonthIdx.get(mIdx);
        if (!existing || (existing.department && !r.department)) {
          runsByMonthIdx.set(mIdx, r);
        }
      });

      const maxRunMonthIdx = runsByMonthIdx.size > 0 ? Math.max(...runsByMonthIdx.keys()) : currentMonthIdx;
      const trendEndMonthIdx =
        targetYear === now.getFullYear() ? Math.max(currentMonthIdx, maxRunMonthIdx) : 11;

      const trendData = [];
      let prevNonZeroAmount = null;
      let totalYtd = 0;
      let peakMonthly = 0;
      let monthsWithPayroll = 0;

      for (let idx = 0; idx <= trendEndMonthIdx; idx += 1) {
        const run = runsByMonthIdx.get(idx);
        const amount = run ? Number(run.netDisbursement || 0) : 0;
        const grossPay = run ? Number(run.grossTotal || 0) : 0;
        const basePay = run
          ? (run.payslips || []).reduce(
              (s, p) => s + Number(p.earnings?.basicSalary || 0),
              0
            )
          : 0;

        let delta = null;
        if (run && prevNonZeroAmount && prevNonZeroAmount > 0) {
          delta = Number((((amount - prevNonZeroAmount) / prevNonZeroAmount) * 100).toFixed(1));
        }
        if (amount > 0) {
          prevNonZeroAmount = amount;
          totalYtd += amount;
          monthsWithPayroll += 1;
          if (amount > peakMonthly) peakMonthly = amount;
        }

        const note = run
          ? `${run.totalEmployees || run.payslips?.length || 0} employees • ${run.status}`
          : "No payroll executed";

        trendData.push({
          month: MONTH_SHORT[idx],
          label: `${MONTH_SHORT[idx]} ${targetYear}`,
          amount,
          basePay,
          grossPay,
          delta,
          note,
          status: run?.status || "Pending",
        });
      }

      const avgMonthly = monthsWithPayroll > 0 ? Math.round(totalYtd / monthsWithPayroll) : 0;
      const executedEntries = trendData.filter((d) => d.amount > 0);
      const latestMonthly =
        executedEntries.length > 0 ? executedEntries[executedEntries.length - 1].amount : 0;

      const salaryTrend = {
        title: "Monthly Salary Trend",
        fiscalYear: `FY ${targetYear}`,
        periodLabel: `Payroll disbursement history (Jan - ${MONTH_SHORT[trendEndMonthIdx]} ${targetYear})`,
        totalYtd,
        totalYtdDisplay: `₹${totalYtd.toLocaleString("en-IN")}`,
        avgMonthly,
        avgMonthlyDisplay: `₹${avgMonthly.toLocaleString("en-IN")}`,
        peakMonthly,
        peakMonthlyDisplay: `₹${peakMonthly.toLocaleString("en-IN")}`,
        latestMonthly,
        latestMonthlyDisplay: `₹${latestMonthly.toLocaleString("en-IN")}`,
        chartData: trendData,
      };

      const probationOrInactiveCount = activeEmployees.filter((e) =>
        ["Probation", "Inactive"].includes(e.employeeStatus)
      ).length;
      const newHireOnboardingCount = pendingDocsCount + probationOrInactiveCount;
      const pendingPayrollCount = (draftOrReadyRuns || []).length;

      const pendingActions = {
        title: "Pending Actions",
        totalPending:
          pendingLeavesCount +
          pendingAttendanceCount +
          pendingPayrollCount +
          newHireOnboardingCount,
        items: [
          {
            id: "leave",
            key: "leave_requests",
            label: "Leave Requests",
            sub: `${pendingLeavesCount} applications pending manager sign-off`,
            count: pendingLeavesCount,
            urgentTag: urgentLeavesCount > 0 ? `${urgentLeavesCount} Urgent (>24h)` : "Up to date",
            route: "/leave",
            actionLabel: "Review Requests",
          },
          {
            id: "attendance",
            key: "attendance_approval",
            label: "Attendance Verification",
            sub: `${pendingAttendanceCount} biometric mismatches & regularization requests`,
            count: pendingAttendanceCount,
            urgentTag: pendingAttendanceCount > 0 ? "Action Needed" : "Synced",
            route: "/attendance",
            actionLabel: "Verify Logs",
          },
          {
            id: "payroll",
            key: "payroll_approval",
            label: "Payroll Authorization",
            sub: `${pendingPayrollCount} monthly batches awaiting approval`,
            count: pendingPayrollCount,
            urgentTag: pendingPayrollCount > 0 ? "Sign-off" : "Cleared",
            route: "/salary",
            actionLabel: "Authorize Payout",
          },
          {
            id: "onboarding",
            key: "new_employees",
            label: "New Hire Onboarding",
            sub: `${newHireOnboardingCount} candidate profiles & KYC documents pending review`,
            count: newHireOnboardingCount,
            urgentTag: newHireOnboardingCount > 0 ? "KYC Queue" : "Verified",
            route: "/employees",
            actionLabel: "Complete KYC",
          },
        ],
      };

      const deptCounts = new Map();
      activeEmployees.forEach((emp) => {
        const deptIdStr = emp.department?._id ? String(emp.department._id) : "unassigned";
        deptCounts.set(deptIdStr, (deptCounts.get(deptIdStr) || 0) + 1);
      });

      const allDeptStats = (allDepartments || []).map((d) => {
        const count = deptCounts.get(String(d._id)) || 0;
        return {
          _id: d._id,
          name: d.departmentName,
          value: count,
          count,
          percentage: pct(count, totalEmployeesCount),
        };
      });

      const employeesPerDepartment = allDeptStats
        .filter((d) => d.count > 0)
        .sort((a, b) => b.count - a.count);

      const birthdaysToday = [];
      const absencesToday = [];

      activeEmployees.forEach((emp) => {
        const empIdStr = String(emp._id);
        const empName =
          emp.name || `${emp.firstName || ""} ${emp.lastName || ""}`.trim() || "Employee";
        const role =
          emp.designation?.designationName ||
          emp.designation?.designationTitle ||
          emp.roleTitle ||
          "Employee";
        const dept = emp.department?.departmentName || "General";
        const initials = getInitials(empName);

        const dobParts = extractDobMonthDay(emp.dateOfBirth);
        if (dobParts && dobParts.month === todayMonth && dobParts.day === todayDay) {
          birthdaysToday.push({
            id: `bday-${empIdStr}`,
            employeeId: emp._id,
            type: "birthday",
            name: empName,
            role,
            dept,
            initials,
            avatarUrl: emp.avatarUrl || null,
            badge: "Birthday",
            message: `${empName} is celebrating their birthday today`,
          });
        }

        const leaveRec = todayLeaveMap.get(empIdStr);
        if (leaveRec) {
          const lvName =
            leaveRec.leaveType?.leaveTypeName || leaveRec.leaveTypeName || "On Leave";
          absencesToday.push({
            id: `leave-${empIdStr}`,
            employeeId: emp._id,
            type: "sick",
            category: lvName,
            name: empName,
            role,
            dept,
            initials,
            avatarUrl: emp.avatarUrl || null,
            badge: lvName,
            message: `${empName} is on ${lvName} today`,
          });
        } else if (todayExplicitAbsentSet.has(empIdStr)) {
          absencesToday.push({
            id: `absent-${empIdStr}`,
            employeeId: emp._id,
            type: "sick",
            category: "Absent",
            name: empName,
            role,
            dept,
            initials,
            avatarUrl: emp.avatarUrl || null,
            badge: "Absent Today",
            message: `${empName} is absent today`,
          });
        }
      });

      const normalizedTodayFilter = String(todayFilter || "all").trim().toLowerCase();
      let todayItems = [...birthdaysToday, ...absencesToday];
      if (normalizedTodayFilter === "birthday") {
        todayItems = birthdaysToday;
      } else if (normalizedTodayFilter === "sick" || normalizedTodayFilter === "absence" || normalizedTodayFilter === "absences") {
        todayItems = absencesToday;
      }

      const todayUpdates = {
        date: todayStr,
        birthdayCount: birthdaysToday.length,
        absenceCount: absencesToday.length,
        filter: normalizedTodayFilter,
        items: todayItems,
      };

      return sendSuccessResponse(res, "Home dashboard data fetched successfully", {
        heroBanner,
        quickStatsPeriod: statsPeriod,
        quickStats,
        attendanceOverview,
        salaryTrend,
        pendingActions,
        employeesPerDepartment,
        allDepartments: allDeptStats,
        todayUpdates,
      });
    } catch (error) {
      console.error("Get Home Dashboard Error:", error);
      return sendErrorResponse(res, 500, "Failed to fetch home dashboard data", error);
    }
  }
}
