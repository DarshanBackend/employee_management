import PDFDocument from "pdfkit";
import UserModel from "../model/user.model.js";
import DepartmentModel from "../model/department.model.js";
import LeaveTypeModel from "../model/leaveType.model.js";
import LeaveModel from "../model/leave.model.js";
import AttendanceModel from "../model/attendance.model.js";
import AttendanceRegularizationModel from "../model/attendanceRegularization.model.js";
import PayrollSettingModel from "../model/payrollSetting.model.js";
import PayrollRunModel from "../model/payrollRun.model.js";
import { computeSalaryForEmployee } from "./payroll.controller.js";
import {
  sendSuccessResponse,
  sendErrorResponse,
} from "../utils/Response.utils.js";

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const formatCurrency = (amount) => {
  if (!amount || isNaN(amount) || amount === 0) return "₹0";
  if (amount >= 10000000) return `₹${(amount / 10000000).toFixed(2)}Cr`;
  if (amount >= 100000) return `₹${(amount / 100000).toFixed(1)}L`;
  if (amount >= 1000) return `₹${(amount / 1000).toFixed(1)}K`;
  return `₹${Math.round(amount)}`;
};

const cleanPrefix = (str, prefix) => {
  if (!str) return "";
  const trimmed = String(str).trim();
  if (trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
    return trimmed.slice(prefix.length).trim();
  }
  return trimmed;
};

const getDynamicPeriodOptions = () => {
  const now = new Date();
  const currentMonthName = now.toLocaleString("en-US", { month: "long" });
  const currentYear = now.getFullYear();

  const quarterNumber = Math.floor(now.getMonth() / 3) + 1;
  const quarterRanges = ["Jan - Mar", "Apr - Jun", "Jul - Sep", "Oct - Dec"];

  return [
    `Period: ${currentMonthName} ${currentYear}`,
    `Period: Q${quarterNumber} ${currentYear} (${quarterRanges[quarterNumber - 1]})`,
    `Period: Year-to-Date ${currentYear}`,
  ];
};

const pad2 = (n) => String(n).padStart(2, "0");

const toIsoDate = (year, monthIndexZeroBased, day) =>
  `${year}-${pad2(monthIndexZeroBased + 1)}-${pad2(day)}`;

const resolvePeriodRange = (selectedPeriodStr, monthParam = null, yearParam = null) => {
  const now = new Date();
  let startYear = now.getFullYear();
  let startMonthIdx = now.getMonth();
  let endYear = startYear;
  let endMonthIdx = startMonthIdx;

  if (monthParam || yearParam) {
    const parsedYear = yearParam ? parseInt(yearParam, 10) : now.getFullYear();
    startYear = !isNaN(parsedYear) ? parsedYear : now.getFullYear();
    endYear = startYear;

    if (monthParam) {
      const mStr = String(monthParam).trim();
      if (/^\d{1,2}$/.test(mStr)) {
        const mNum = Math.min(12, Math.max(1, parseInt(mStr, 10)));
        startMonthIdx = mNum - 1;
        endMonthIdx = startMonthIdx;
      } else {
        const idx = MONTH_NAMES.findIndex((m) => m.toLowerCase() === mStr.toLowerCase());
        if (idx >= 0) {
          startMonthIdx = idx;
          endMonthIdx = idx;
        }
      }
    } else {
      startMonthIdx = 0;
      endMonthIdx = 11;
    }
  } else if (selectedPeriodStr && typeof selectedPeriodStr === "string") {
    const clean = cleanPrefix(selectedPeriodStr, "Period:");
    const qMatch = clean.match(/^Q([1-4])\s+(\d{4})/i);
    const ytdMatch = clean.match(/Year-to-Date\s+(\d{4})/i);
    const monthMatch = clean.match(/^([a-zA-Z]+)\s+(\d{4})$/);

    if (qMatch) {
      const q = parseInt(qMatch[1], 10);
      const y = parseInt(qMatch[2], 10);
      startYear = y;
      endYear = y;
      startMonthIdx = (q - 1) * 3;
      endMonthIdx = startMonthIdx + 2;
    } else if (ytdMatch) {
      const y = parseInt(ytdMatch[1], 10);
      startYear = y;
      endYear = y;
      startMonthIdx = 0;
      endMonthIdx = y === now.getFullYear() ? now.getMonth() : 11;
    } else if (monthMatch) {
      const mIdx = MONTH_NAMES.findIndex(
        (m) => m.toLowerCase() === monthMatch[1].toLowerCase()
      );
      const y = parseInt(monthMatch[2], 10);
      if (mIdx >= 0 && !isNaN(y)) {
        startYear = y;
        endYear = y;
        startMonthIdx = mIdx;
        endMonthIdx = mIdx;
      }
    }
  }

  const lastDay = new Date(endYear, endMonthIdx + 1, 0).getDate();
  const startDateStr = toIsoDate(startYear, startMonthIdx, 1);
  const endDateStr = toIsoDate(endYear, endMonthIdx, lastDay);

  const cycleNames = [];
  for (let y = startYear; y <= endYear; y++) {
    const mStart = y === startYear ? startMonthIdx : 0;
    const mEnd = y === endYear ? endMonthIdx : 11;
    for (let m = mStart; m <= mEnd; m++) {
      cycleNames.push(`${MONTH_NAMES[m]} ${y}`);
    }
  }

  let prevStartMonthIdx = startMonthIdx - 1;
  let prevYear = startYear;
  if (prevStartMonthIdx < 0) {
    prevStartMonthIdx = 11;
    prevYear -= 1;
  }
  const prevLastDay = new Date(prevYear, prevStartMonthIdx + 1, 0).getDate();
  const prevStartDateStr = toIsoDate(prevYear, prevStartMonthIdx, 1);
  const prevEndDateStr = toIsoDate(prevYear, prevStartMonthIdx, prevLastDay);
  const prevCycleName = `${MONTH_NAMES[prevStartMonthIdx]} ${prevYear}`;

  return {
    startDateStr,
    endDateStr,
    cycleNames,
    prevStartDateStr,
    prevEndDateStr,
    prevCycleName,
    targetMonthName: MONTH_NAMES[endMonthIdx],
    targetYear: endYear,
  };
};

const generateAnalyticsPdfBuffer = (analyticsData) => {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 40, size: "A4" });
      const buffers = [];

      doc.on("data", (chunk) => buffers.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(buffers)));

      doc.fillColor("#0F766E").fontSize(22).font("Helvetica-Bold").text("Reports & Analytics");
      doc.moveDown(0.2);
      doc.fillColor("#64748B").fontSize(10).font("Helvetica").text("Key organization metrics, headcount, attendance & payroll insights");
      doc.moveDown(0.4);

      doc.fillColor("#0F766E").fontSize(9).font("Helvetica-Bold");
      doc.text(`${analyticsData.selectedPeriod}   |   ${analyticsData.selectedDepartment}`);
      doc.fillColor("#94A3B8").fontSize(8).font("Helvetica").text(`Generated on: ${new Date().toLocaleString()}`);
      doc.moveDown(0.6);

      doc.strokeColor("#E2E8F0").lineWidth(1).moveTo(40, doc.y).lineTo(555, doc.y).stroke();
      doc.moveDown(0.8);

      doc.fillColor("#0F766E").fontSize(12).font("Helvetica-Bold").text("KEY PERFORMANCE INDICATORS (KPIs)");
      doc.moveDown(0.4);

      const kpis = [
        `Total Headcount: ${analyticsData.kpis.totalHeadcount.value} (${analyticsData.kpis.totalHeadcount.trend})`,
        `Avg Attendance: ${analyticsData.kpis.avgAttendance.value} (${analyticsData.kpis.avgAttendance.trend})`,
        `Leave Utilization: ${analyticsData.kpis.leaveUtilization.value} (${analyticsData.kpis.leaveUtilization.trend})`,
        `Monthly Payroll: ${analyticsData.kpis.monthlyPayroll.value} (${analyticsData.kpis.monthlyPayroll.trend})`,
      ];

      doc.font("Helvetica").fontSize(10).fillColor("#1E293B");
      kpis.forEach((kpi) => {
        doc.text(`•  ${kpi}`);
        doc.moveDown(0.2);
      });
      doc.moveDown(0.6);

      doc.fillColor("#0F766E").fontSize(12).font("Helvetica-Bold").text("HEADCOUNT BY DEPARTMENT");
      doc.moveDown(0.3);
      doc.font("Helvetica").fontSize(9).fillColor("#334155");
      analyticsData.headcountByDepartment.forEach((item) => {
        doc.text(`${item.department.padEnd(25, " ")}:  ${item.count} employees (${item.percentage}%)`);
        doc.moveDown(0.15);
      });
      doc.moveDown(0.6);

      doc.fillColor("#0F766E").fontSize(12).font("Helvetica-Bold").text("ATTENDANCE PUNCTUALITY ANALYSIS");
      doc.moveDown(0.3);
      doc.font("Helvetica").fontSize(9).fillColor("#334155");
      analyticsData.attendancePunctuality.forEach((item) => {
        doc.text(`${item.category.padEnd(35, " ")}:  ${item.count} (${item.percentage}%)`);
        doc.moveDown(0.15);
      });
      doc.moveDown(0.6);

      doc.fillColor("#0F766E").fontSize(12).font("Helvetica-Bold").text("LEAVE CATEGORIES BREAKDOWN");
      doc.moveDown(0.3);
      doc.font("Helvetica").fontSize(9).fillColor("#334155");
      analyticsData.leaveCategoriesBreakdown.forEach((item) => {
        doc.text(`${item.category.padEnd(25, " ")}:  ${item.days} Days (${item.percentage}%)`);
        doc.moveDown(0.15);
      });
      doc.moveDown(0.6);

      doc.fillColor("#0F766E").fontSize(12).font("Helvetica-Bold").text("PAYROLL EXPENSE ALLOCATION");
      doc.moveDown(0.3);
      doc.font("Helvetica").fontSize(9).fillColor("#334155");
      analyticsData.payrollExpenseAllocation.forEach((item) => {
        doc.text(`${item.component.padEnd(30, " ")}:  ${item.percentage}% (~${item.estimatedAmount})`);
        doc.moveDown(0.15);
      });
      doc.moveDown(0.6);

      if (analyticsData.attendanceSummary) {
        const ms = analyticsData.attendanceSummary.monthly || {};
        const td = analyticsData.attendanceSummary.today || {};
        doc.fillColor("#0F766E").fontSize(12).font("Helvetica-Bold").text("ATTENDANCE SUMMARY");
        doc.moveDown(0.3);
        doc.font("Helvetica").fontSize(9).fillColor("#334155");
        [
          `Total Attendance Records: ${ms.totalRecords ?? 0}`,
          `Total Work Hours: ${ms.totalWorkHours ?? "0h 00m"}`,
          `Total Overtime: ${ms.totalOvertimeHours ?? "0h 00m"}`,
          `Late Arrivals: ${ms.totalLateCount ?? 0}`,
          `Pending Regularizations: ${ms.pendingRegularizations ?? 0}`,
          `Present Today: ${td.present ?? 0}   |   Absent Today: ${td.absent ?? 0}   |   On Leave Today: ${td.onLeave ?? 0}`,
        ].forEach((line) => {
          doc.text(line);
          doc.moveDown(0.15);
        });
        doc.moveDown(0.6);
      }

      if (Array.isArray(analyticsData.payrollRuns) && analyticsData.payrollRuns.length > 0) {
        doc.fillColor("#0F766E").fontSize(12).font("Helvetica-Bold").text("PAYROLL RUNS");
        doc.moveDown(0.3);
        doc.font("Helvetica").fontSize(9).fillColor("#334155");
        analyticsData.payrollRuns.forEach((run) => {
          doc.text(`${run.cycle} (${run.departmentName})  -  ${run.totalEmployees} Employees  -  Net: ${formatCurrency(run.netDisbursement)}  [${run.status}]`);
          doc.moveDown(0.15);
        });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
};

const calculateDynamicAnalytics = async (
  selectedPeriodStr,
  selectedDeptStr,
  monthParam = null,
  yearParam = null
) => {
  const dynamicPeriods = getDynamicPeriodOptions();
  const period =
    selectedPeriodStr ||
    (monthParam && yearParam
      ? `Period: ${monthParam} ${yearParam}`
      : dynamicPeriods[0]);
  const departmentParam = selectedDeptStr || "Dept: All Departments";

  const {
    startDateStr,
    endDateStr,
    cycleNames,
    prevStartDateStr,
    prevEndDateStr,
    prevCycleName,
  } = resolvePeriodRange(period, monthParam, yearParam);

  const rawDeptName = cleanPrefix(departmentParam, "Dept:");
  const isFilteredByDept = rawDeptName && rawDeptName !== "All Departments";

  const dbDepartments = await DepartmentModel.find({ isDeleted: { $ne: true } })
    .select("departmentName color")
    .sort({ departmentName: 1 })
    .lean();

  const deptMap = new Map();
  dbDepartments.forEach((d) => {
    deptMap.set(String(d._id), d);
    deptMap.set(d.departmentName.toLowerCase(), d);
  });

  const departmentDropdownOptions = [
    "Dept: All Departments",
    ...dbDepartments.map((d) => `Dept: ${d.departmentName}`),
  ];

  let targetDepartmentId = null;
  if (isFilteredByDept) {
    const matchedDept = deptMap.get(rawDeptName.toLowerCase());
    if (matchedDept) {
      targetDepartmentId = matchedDept._id;
    }
  }

  const employeeFilter = { role: "employee", isUserDeleted: { $ne: true } };
  if (targetDepartmentId) {
    employeeFilter.department = targetDepartmentId;
  }

  const employees = await UserModel.find(employeeFilter)
    .select("name firstName lastName department createdAt employeeStatus joiningDate salary")
    .populate("department", "departmentName color")
    .lean();

  const totalHeadcount = employees.length;
  const employeeIds = employees.map((e) => e._id);
  const employeeIdSet = new Set(employeeIds.map((id) => String(id)));

  const now = new Date();
  const startOfCurrentMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const newJoineesThisMonth = employees.filter(
    (e) => e.createdAt && new Date(e.createdAt) >= startOfCurrentMonth
  ).length;

  const previousMonthHeadcount = totalHeadcount - newJoineesThisMonth;
  let momTrend = "↑ +0% MoM";
  const isHeadcountPositive = true;

  if (previousMonthHeadcount > 0) {
    const momPct = ((newJoineesThisMonth / previousMonthHeadcount) * 100).toFixed(1);
    momTrend = `↑ +${momPct}% MoM`;
  } else if (totalHeadcount > 0) {
    momTrend = `↑ +${totalHeadcount * 100}% MoM`;
  }

  const colorPalette = [
    "#0F766E", "#0EA5E9", "#8B5CF6", "#F97316", "#10B981",
    "#EC4899", "#F59E0B", "#6366F1", "#14B8A6", "#84CC16"
  ];

  let headcountByDepartment = [];

  if (isFilteredByDept) {
    headcountByDepartment = [
      {
        department: rawDeptName,
        count: totalHeadcount,
        percentage: totalHeadcount > 0 ? 100.0 : 0.0,
        color: deptMap.get(rawDeptName.toLowerCase())?.color || "#0F766E",
      },
    ];
  } else {
    const deptCountMap = new Map();
    employees.forEach((emp) => {
      const dName = emp.department?.departmentName || "General / Unassigned";
      deptCountMap.set(dName, (deptCountMap.get(dName) || 0) + 1);
    });

    const allDeptNames = Array.from(
      new Set([
        ...dbDepartments.map((d) => d.departmentName),
        ...Array.from(deptCountMap.keys()),
      ])
    );

    headcountByDepartment = allDeptNames.map((dName, idx) => {
      const count = deptCountMap.get(dName) || 0;
      const pct =
        totalHeadcount > 0
          ? Number(((count / totalHeadcount) * 100).toFixed(1))
          : 0;
      const deptObj = deptMap.get(dName.toLowerCase());

      return {
        department: dName,
        count,
        percentage: pct,
        color: deptObj?.color || colorPalette[idx % colorPalette.length],
      };
    });

    headcountByDepartment.sort((a, b) => b.count - a.count);
  }

  const todayStr = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;

  const [
    periodAttendances,
    prevPeriodAttendances,
    periodApprovedLeaves,
    prevPeriodApprovedLeaves,
    dbLeaveTypes,
    payrollSetting,
    periodRuns,
    prevRuns,
    todayAttendances,
    todayApprovedLeaves,
    pendingRegularizationsCount,
  ] = await Promise.all([
    AttendanceModel.find({
      employee: { $in: employeeIds },
      date: { $gte: startDateStr, $lte: endDateStr },
    })
      .select("status date employee totalWorkMinutes overtimeMinutes")
      .lean(),
    AttendanceModel.find({
      employee: { $in: employeeIds },
      date: { $gte: prevStartDateStr, $lte: prevEndDateStr },
    })
      .select("status date employee")
      .lean(),
    LeaveModel.find({
      employee: { $in: employeeIds },
      status: "Approved",
      fromDate: { $lte: endDateStr },
      toDate: { $gte: startDateStr },
    })
      .select("leaveTypeName totalDays fromDate toDate employee")
      .lean(),
    LeaveModel.find({
      employee: { $in: employeeIds },
      status: "Approved",
      fromDate: { $lte: prevEndDateStr },
      toDate: { $gte: prevStartDateStr },
    })
      .select("totalDays")
      .lean(),
    LeaveTypeModel.find({ isDeleted: { $ne: true } })
      .select("leaveTypeName leaveBalance color")
      .sort({ leaveBalance: -1 })
      .lean(),
    PayrollSettingModel.findOne().lean(),
    PayrollRunModel.find({ cycle: { $in: cycleNames } })
      .sort({ createdAt: -1 })
      .lean(),
    PayrollRunModel.find({ cycle: prevCycleName })
      .sort({ createdAt: -1 })
      .lean(),
    AttendanceModel.find({
      employee: { $in: employeeIds },
      date: todayStr,
    })
      .select("status employee checkInTime")
      .lean(),
    LeaveModel.find({
      employee: { $in: employeeIds },
      status: "Approved",
      fromDate: { $lte: todayStr },
      toDate: { $gte: todayStr },
      isDeleted: { $ne: true },
    })
      .select("employee")
      .lean(),
    AttendanceRegularizationModel.countDocuments({
      employee: { $in: employeeIds },
      status: "Pending",
    }),
  ]);

  let punctualityOnTimeCount = 0;
  let punctualityLateCount = 0;

  periodAttendances.forEach((att) => {
    const st = String(att.status || "").trim();
    if (st === "Present" || st === "Regularized") {
      punctualityOnTimeCount += 1;
    } else if (st === "Late") {
      punctualityLateCount += 1;
    } else if (st === "Half Day") {
      punctualityOnTimeCount += 1;
    }
  });

  const punctualityLeaveCount = periodApprovedLeaves.length;

  const punctualityTotal =
    punctualityOnTimeCount +
    punctualityLateCount +
    punctualityLeaveCount;

  const attendancePunctuality = [
    {
      category: "On-Time Arrivals",
      count: punctualityOnTimeCount,
      percentage:
        punctualityTotal > 0
          ? Number(((punctualityOnTimeCount / punctualityTotal) * 100).toFixed(1))
          : 0,
      color: "#10B981",
    },
    {
      category: "Late Arrivals",
      count: punctualityLateCount,
      percentage:
        punctualityTotal > 0
          ? Number(((punctualityLateCount / punctualityTotal) * 100).toFixed(1))
          : 0,
      color: "#F97316",
    },
    {
      category: "Approved Leaves",
      count: punctualityLeaveCount,
      percentage:
        punctualityTotal > 0
          ? Number(((punctualityLeaveCount / punctualityTotal) * 100).toFixed(1))
          : 0,
      color: "#6366F1",
    },
  ];

  const avgAttendancePct =
    punctualityTotal > 0
      ? (
          ((punctualityOnTimeCount + punctualityLateCount) / punctualityTotal) *
          100
        ).toFixed(1)
      : "0.0";

  let prevAttOnTimeOrLate = 0;
  prevPeriodAttendances.forEach((att) => {
    const st = String(att.status || "").trim();
    if (["Present", "Regularized", "Late", "Half Day"].includes(st)) {
      prevAttOnTimeOrLate += 1;
    }
  });
  const prevAttDenom = prevAttOnTimeOrLate + prevPeriodApprovedLeaves.length;
  const prevAttPct = prevAttDenom > 0 ? (prevAttOnTimeOrLate / prevAttDenom) * 100 : 0;
  const attDiff = Number((Number(avgAttendancePct) - prevAttPct).toFixed(1));
  const avgAttendanceTrend =
    prevAttDenom > 0
      ? `${attDiff >= 0 ? "↑ +" : "↓ "}${attDiff}% vs prev`
      : "Current month";

  const leaveDaysByType = new Map();
  let totalLeaveDays = 0;

  periodApprovedLeaves.forEach((lv) => {
    const ltName = String(lv.leaveTypeName || "Leave").trim();
    const days = Number(lv.totalDays) || 1;
    leaveDaysByType.set(ltName, (leaveDaysByType.get(ltName) || 0) + days);
    totalLeaveDays += days;
  });

  const leaveTypeNamesSet = new Set([
    ...dbLeaveTypes.map((lt) => lt.leaveTypeName),
    ...Array.from(leaveDaysByType.keys()),
  ]);

  const leaveTypeColorMap = new Map();
  dbLeaveTypes.forEach((lt, idx) => {
    leaveTypeColorMap.set(
      lt.leaveTypeName.toLowerCase(),
      lt.color || colorPalette[idx % colorPalette.length]
    );
  });

  let leaveCategoriesBreakdown = Array.from(leaveTypeNamesSet).map((name, idx) => {
    const days = leaveDaysByType.get(name) || 0;
    return {
      category: name,
      days,
      percentage:
        totalLeaveDays > 0
          ? Number(((days / totalLeaveDays) * 100).toFixed(1))
          : 0,
      color:
        leaveTypeColorMap.get(name.toLowerCase()) ||
        colorPalette[idx % colorPalette.length],
    };
  });

  leaveCategoriesBreakdown.sort((a, b) => b.days - a.days || a.category.localeCompare(b.category));
  if (totalLeaveDays > 0) {
    const nonZero = leaveCategoriesBreakdown.filter((item) => item.days > 0);
    if (nonZero.length > 0) {
      leaveCategoriesBreakdown = nonZero;
    }
  } else {
    leaveCategoriesBreakdown = leaveCategoriesBreakdown.slice(0, 5);
  }

  const prevLeaveDays = prevPeriodApprovedLeaves.reduce(
    (s, lv) => s + (Number(lv.totalDays) || 0),
    0
  );
  let leaveTrend = "0% vs prev";
  let isLeavePositive = true;
  if (prevLeaveDays > 0) {
    const lvPct = Math.round(((totalLeaveDays - prevLeaveDays) / prevLeaveDays) * 100);
    leaveTrend = `${lvPct >= 0 ? "↑ +" : "↓ "}${lvPct}% vs prev`;
    isLeavePositive = lvPct <= 0;
  } else if (totalLeaveDays > 0) {
    leaveTrend = `${totalLeaveDays} Day(s) approved`;
  }

  const resolvePayrollTotalsForPeriod = (runsList) => {
    let gross = 0;
    let basic = 0;
    let hra = 0;
    let special = 0;
    let deductions = 0;
    let net = 0;
    let foundFromRun = false;

    const latestRunByCycle = new Map();
    runsList.forEach((run) => {
      if (isFilteredByDept) {
        const matchesDeptRun =
          (targetDepartmentId && run.department && String(run.department) === String(targetDepartmentId)) ||
          (!run.department && Array.isArray(run.payslips));
        if (matchesDeptRun && !latestRunByCycle.has(run.cycle)) {
          latestRunByCycle.set(run.cycle, run);
        }
      } else if (!run.department && !latestRunByCycle.has(run.cycle)) {
        latestRunByCycle.set(run.cycle, run);
      }
    });

    if (!isFilteredByDept && latestRunByCycle.size === 0 && runsList.length > 0) {
      runsList.forEach((run) => {
        if (!latestRunByCycle.has(run.cycle)) {
          latestRunByCycle.set(run.cycle, run);
        }
      });
    }

    if (latestRunByCycle.size > 0) {
      latestRunByCycle.forEach((run) => {
        const payslips = Array.isArray(run.payslips) ? run.payslips : [];
        const matchedPayslips = isFilteredByDept
          ? payslips.filter((p) => {
              const pDeptId = p.departmentId ? String(p.departmentId) : "";
              const pEmpId = p.employee ? String(p.employee) : "";
              return (
                (targetDepartmentId && pDeptId === String(targetDepartmentId)) ||
                employeeIdSet.has(pEmpId)
              );
            })
          : payslips;

        if (matchedPayslips.length > 0) {
          foundFromRun = true;
          matchedPayslips.forEach((p) => {
            gross += Number(p.grossPay) || 0;
            basic += Number(p.earnings?.basicSalary) || 0;
            hra += Number(p.earnings?.hra) || 0;
            special += Number(p.earnings?.specialAllowance) || 0;
            deductions += Number(p.deductions?.totalDeductions) || 0;
            net += Number(p.netPay) || 0;
          });
        }
      });
    }

    return { foundFromRun, gross, basic, hra, special, deductions, net };
  };

  let payrollTotals = resolvePayrollTotalsForPeriod(periodRuns);

  if (!payrollTotals.foundFromRun) {
    let gross = 0;
    let basic = 0;
    let hra = 0;
    let special = 0;
    let deductions = 0;
    let net = 0;

    employees.forEach((emp) => {
      const monthlySalary = emp.salary && emp.salary > 0 ? emp.salary : 45000;
      const computed = computeSalaryForEmployee(monthlySalary, payrollSetting, {
        daysWorked: 22,
        totalWorkingDays: 22,
        includePt: false,
        basicSalaryPercentage: 50,
        hraPercentage: 40,
      });
      gross += computed.grossPay;
      basic += computed.earnings.basicSalary;
      hra += computed.earnings.hra;
      special += computed.earnings.specialAllowance;
      deductions += computed.deductions.totalDeductions;
      net += computed.netPay;
    });

    payrollTotals = {
      foundFromRun: false,
      gross,
      basic,
      hra,
      special,
      deductions,
      net,
    };
  }

  const totalMonthlyPayrollAmount = payrollTotals.gross;
  const totalStatutoryAndDeductions = payrollTotals.deductions;
  const totalAllowancesNetOfDeductions = Math.max(
    0,
    payrollTotals.net - payrollTotals.basic - payrollTotals.hra
  );

  const calcShare = (val) =>
    totalMonthlyPayrollAmount > 0
      ? Number(((val / totalMonthlyPayrollAmount) * 100).toFixed(1))
      : 0;

  const baseShare = calcShare(payrollTotals.basic);
  const hraShare = calcShare(payrollTotals.hra);
  const dedShare = calcShare(totalStatutoryAndDeductions);
  const specialShare =
    totalMonthlyPayrollAmount > 0
      ? Number(Math.max(0, 100 - baseShare - hraShare - dedShare).toFixed(1))
      : 0;

  const payrollExpenseAllocation = [
    {
      component: "Base Salaries (Fixed)",
      percentage: baseShare,
      color: "#0F766E",
      estimatedAmount: formatCurrency(payrollTotals.basic),
    },
    {
      component: "House Rent Allowance (HRA)",
      percentage: hraShare,
      color: "#0EA5E9",
      estimatedAmount: formatCurrency(payrollTotals.hra),
    },
    {
      component: "Special & Other Allowances",
      percentage: specialShare,
      color: "#10B981",
      estimatedAmount: formatCurrency(totalAllowancesNetOfDeductions),
    },
    {
      component: "Statutory Taxes & Deductions",
      percentage: dedShare,
      color: "#EF4444",
      estimatedAmount: formatCurrency(totalStatutoryAndDeductions),
    },
  ];

  const prevPayrollTotals = resolvePayrollTotalsForPeriod(prevRuns);
  let payrollTrend = "Current cycle";
  let isPayrollPositive = true;
  if (prevPayrollTotals.foundFromRun && prevPayrollTotals.gross > 0) {
    const payDiffPct = Number(
      (((totalMonthlyPayrollAmount - prevPayrollTotals.gross) / prevPayrollTotals.gross) * 100).toFixed(1)
    );
    payrollTrend = `${payDiffPct >= 0 ? "↑ +" : "↓ "}${payDiffPct}% MoM`;
    isPayrollPositive = payDiffPct >= 0;
  }

  let periodTotalWorkMinutes = 0;
  let periodTotalOvertimeMinutes = 0;
  periodAttendances.forEach((att) => {
    periodTotalWorkMinutes += att.totalWorkMinutes || 0;
    periodTotalOvertimeMinutes += att.overtimeMinutes || 0;
  });

  const periodWorkHoursDisplay = `${Math.floor(periodTotalWorkMinutes / 60)}h ${String(periodTotalWorkMinutes % 60).padStart(2, "0")}m`;
  const periodOvertimeDisplay = `${Math.floor(periodTotalOvertimeMinutes / 60)}h ${String(periodTotalOvertimeMinutes % 60).padStart(2, "0")}m`;

  const todayAttMap = new Map();
  todayAttendances.forEach((att) => {
    todayAttMap.set(String(att.employee), att);
  });
  const todayLeaveSet = new Set(todayApprovedLeaves.map((lv) => String(lv.employee)));

  let todayPresent = 0;
  let todayLate = 0;
  let todayHalfDay = 0;
  let todayOnLeave = 0;
  let todayRegularized = 0;
  let todayAbsent = 0;

  employees.forEach((emp) => {
    const idStr = String(emp._id);
    const att = todayAttMap.get(idStr);
    let st = "Absent";
    if (att) {
      st = String(att.status || (att.checkInTime ? "Present" : "Absent")).trim();
    } else if (todayLeaveSet.has(idStr)) {
      st = "On Leave";
    }
    if (st === "Present") todayPresent++;
    else if (st === "Late") todayLate++;
    else if (st === "Half Day") todayHalfDay++;
    else if (st === "On Leave") todayOnLeave++;
    else if (st === "Regularized") todayRegularized++;
    else todayAbsent++;
  });

  const todayAttendanceRate = totalHeadcount
    ? Math.round(((todayPresent + todayLate + todayRegularized) / totalHeadcount) * 100)
    : 0;

  const attendanceSummary = {
    today: {
      totalEmployees: totalHeadcount,
      present: todayPresent + todayRegularized,
      late: todayLate,
      halfDay: todayHalfDay,
      onLeave: todayOnLeave,
      absent: todayAbsent,
      regularized: todayRegularized,
      attendanceRate: todayAttendanceRate,
    },
    monthly: {
      totalRecords: periodAttendances.length,
      totalWorkHours: periodWorkHoursDisplay,
      totalOvertimeHours: periodOvertimeDisplay,
      totalLateCount: punctualityLateCount,
      pendingRegularizations: pendingRegularizationsCount,
    },
  };

  const filteredPayrollRuns = (isFilteredByDept
    ? periodRuns.filter(
        (r) =>
          (targetDepartmentId && r.department && String(r.department) === String(targetDepartmentId)) ||
          (r.departmentName && r.departmentName.toLowerCase() === rawDeptName.toLowerCase())
      )
    : periodRuns
  ).map((r) => ({
    _id: r._id,
    cycle: r.cycle,
    month: r.month,
    year: r.year,
    departmentName: r.departmentName || "All Departments",
    totalEmployees: r.totalEmployees ?? 0,
    grossTotal: r.grossTotal ?? 0,
    totalDeductions: r.totalDeductions ?? 0,
    netDisbursement: r.netDisbursement ?? 0,
    status: r.status || "Completed",
    executedAt: r.executedAt || r.createdAt,
  }));

  return {
    selectedPeriod: period.startsWith("Period:") ? period : `Period: ${period}`,
    selectedDepartment: departmentParam.startsWith("Dept:")
      ? departmentParam
      : `Dept: ${departmentParam}`,
    filterOptions: {
      periods: dynamicPeriods,
      departments: departmentDropdownOptions,
    },
    kpis: {
      totalHeadcount: {
        title: "Total Headcount",
        value: totalHeadcount,
        trend: momTrend,
        isPositive: isHeadcountPositive,
      },
      avgAttendance: {
        title: "Avg Attendance",
        value: `${avgAttendancePct}%`,
        trend: avgAttendanceTrend,
        isPositive: attDiff >= 0,
      },
      leaveUtilization: {
        title: "Leave Utilization",
        value: `${totalLeaveDays} Days`,
        trend: leaveTrend,
        isPositive: isLeavePositive,
      },
      monthlyPayroll: {
        title: "Monthly Payroll",
        value: formatCurrency(totalMonthlyPayrollAmount),
        rawAmount: totalMonthlyPayrollAmount,
        netAmount: payrollTotals.net,
        deductionsAmount: payrollTotals.deductions,
        trend: payrollTrend,
        isPositive: isPayrollPositive,
      },
    },
    attendanceSummary,
    payrollRuns: filteredPayrollRuns,
    headcountByDepartment,
    attendancePunctuality,
    leaveCategoriesBreakdown,
    payrollExpenseAllocation,
  };
};

export class ReportsAnalyticsController {
  static async getReportsAnalytics(req, res) {
    try {
      const { period, department, month, year } = { ...req.query, ...req.body };
      const analyticsData = await calculateDynamicAnalytics(period, department, month, year);

      return sendSuccessResponse(
        res,
        "Reports & Analytics fetched successfully",
        analyticsData
      );
    } catch (error) {
      console.error("Get Reports Analytics Error:", error);
      return sendErrorResponse(
        res,
        500,
        "Failed to fetch reports analytics",
        error
      );
    }
  }

  static async exportAnalyticsPdf(req, res) {
    try {
      const { period, department, month, year } = { ...req.query, ...req.body };
      const analyticsData = await calculateDynamicAnalytics(period, department, month, year);

      const pdfBuffer = await generateAnalyticsPdfBuffer(analyticsData);

      const cleanPeriod = cleanPrefix(
        analyticsData.selectedPeriod,
        "Period:"
      ).replace(/[^a-zA-Z0-9]/g, "_");
      const fileName = `Reports_Analytics_${cleanPeriod}.pdf`;

      res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Length", pdfBuffer.length);
      res.setHeader(
        "Access-Control-Expose-Headers",
        "Content-Disposition, X-File-Name"
      );
      res.setHeader("X-File-Name", fileName);

      return res.end(pdfBuffer);
    } catch (error) {
      console.error("Export Analytics PDF Error:", error);
      return sendErrorResponse(res, 500, "Failed to export analytics PDF", error);
    }
  }
}
