import mongoose from "mongoose";
import PayrollSettingModel, {
  PAY_FREQUENCY_OPTIONS,
  CALCULATION_BASIS_OPTIONS,
  SALARY_PAYOUT_OPTIONS,
  ATTENDANCE_CUTOFF_OPTIONS,
} from "../model/payrollSetting.model.js";
import UserModel from "../model/user.model.js";
import DepartmentModel from "../model/department.model.js";
import DesignationModel from "../model/designation.model.js";
import AttendanceModel from "../model/attendance.model.js";
import LeaveModel from "../model/leave.model.js";
import "../model/leaveType.model.js";
import PayrollRunModel from "../model/payrollRun.model.js";
import { recordAuditLog } from "../utils/auditLogger.js";
import { notifyUser, notifyAdmins } from "../utils/notification.util.js";
import {
  sendSuccessResponse,
  sendErrorResponse,
  sendBadRequestResponse,
  sendNotFoundResponse,
} from "../utils/Response.utils.js";

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const escapeRegex = (str = "") =>
  String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const parseEmployeeJoiningDateStr = (emp) => {
  const raw = emp?.joiningDate ? String(emp.joiningDate).trim() : "";
  if (raw) {
    const datePart = raw.split("T")[0];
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
    const parsed = new Date(raw);
    if (!isNaN(parsed.getTime())) {
      return parsed.toISOString().slice(0, 10);
    }
  }
  if (emp?.createdAt) {
    const created = new Date(emp.createdAt);
    if (!isNaN(created.getTime())) {
      return created.toISOString().slice(0, 10);
    }
  }
  return null;
};

const isEmployeeEligibleForCycle = (emp, targetYear, monthIdx) => {
  const yr = Number(targetYear) || new Date().getFullYear();
  const mo = typeof monthIdx === "number" && monthIdx >= 0 && monthIdx < 12 ? monthIdx : new Date().getMonth();
  const daysInMonth = new Date(yr, mo + 1, 0).getDate();
  const cycleEndStr = `${yr}-${String(mo + 1).padStart(2, "0")}-${String(daysInMonth).padStart(2, "0")}`;
  const joinedStr = parseEmployeeJoiningDateStr(emp);
  if (!joinedStr) return true;
  return joinedStr <= cycleEndStr;
};

const normalizeCycleInput = (cycle, month, year) => {
  const now = new Date();
  const currentMonthName = MONTH_NAMES[now.getMonth()];
  const currentYearNum = now.getFullYear();

  let targetMonth = month || null;
  let targetYear = year ? parseInt(year, 10) : null;

  if (cycle && typeof cycle === "string" && cycle.trim()) {
    const rawCycle = cycle.trim();
    const isoMatch = rawCycle.match(/^(\d{4})-(\d{1,2})$/);
    if (isoMatch) {
      const mIdx = parseInt(isoMatch[2], 10) - 1;
      if (mIdx >= 0 && mIdx < 12) {
        targetMonth = MONTH_NAMES[mIdx];
      }
      targetYear = parseInt(isoMatch[1], 10) || currentYearNum;
    } else {
      const parts = rawCycle.split(/\s+/);
      if (parts.length >= 2) {
        targetMonth = parts[0];
        targetYear = parseInt(parts[1], 10) || currentYearNum;
      } else {
        targetMonth = parts[0];
      }
    }
  }

  targetMonth = targetMonth || currentMonthName;
  targetYear = targetYear || currentYearNum;

  let matchedMonthIdx = MONTH_NAMES.findIndex(
    (m) => m.toLowerCase() === String(targetMonth).trim().toLowerCase()
  );
  if (matchedMonthIdx < 0) {
    matchedMonthIdx = MONTH_NAMES.findIndex(
      (m) => m.slice(0, 3).toLowerCase() === String(targetMonth).trim().slice(0, 3).toLowerCase()
    );
  }
  if (matchedMonthIdx >= 0) {
    targetMonth = MONTH_NAMES[matchedMonthIdx];
  }

  const monthIdx = matchedMonthIdx >= 0 ? matchedMonthIdx : now.getMonth();
  const paddedMonth = String(monthIdx + 1).padStart(2, "0");
  const monthPrefix = `${targetYear}-${paddedMonth}`;
  const cycleName = `${targetMonth} ${targetYear}`;

  return { targetMonth, targetYear, monthIdx, monthPrefix, cycleName };
};

const getCycleWorkingDays = (yearNum, monthIdx, settings) => {
  const yr = Number(yearNum) || new Date().getFullYear();
  const mo = typeof monthIdx === "number" && monthIdx >= 0 && monthIdx < 12 ? monthIdx : new Date().getMonth();
  const actualDays = new Date(yr, mo + 1, 0).getDate();
  const basis = settings?.payCycleAndSchedule?.calculateOnBasis || "Actual Calendar Days";

  if (basis === "30 Days Fixed") {
    return 30;
  }

  if (basis === "Working Days (Excl. Weekends)") {
    let workingDays = 0;
    for (let d = 1; d <= actualDays; d += 1) {
      const dow = new Date(yr, mo, d).getDay();
      if (dow !== 0 && dow !== 6) {
        workingDays += 1;
      }
    }
    return workingDays;
  }

  return actualDays;
};

const getStandardCalcOptions = (settings, extra = {}) => ({
  includePt: Boolean(settings?.statutoryCompliance?.professionalTax?.enabled),
  includeTds: Boolean(settings?.statutoryCompliance?.taxDeductedAtSource?.enabled),
  ...extra,
});

const calculateMonthlyTdsFromSlabs = (monthlySalary) => {
  const validMonthly = Number(monthlySalary) > 0 ? Number(monthlySalary) : 0;
  if (validMonthly <= 0) return 0;

  const annualGross = validMonthly * 12;
  const standardDeduction = 75000;
  const annualTaxable = Math.max(0, annualGross - standardDeduction);

  if (annualTaxable <= 700000) {
    return 0;
  }

  let annualTax = 0;
  if (annualTaxable > 300000) {
    annualTax += Math.min(annualTaxable - 300000, 400000) * 0.05;
  }
  if (annualTaxable > 700000) {
    annualTax += Math.min(annualTaxable - 700000, 300000) * 0.1;
  }
  if (annualTaxable > 1000000) {
    annualTax += Math.min(annualTaxable - 1000000, 200000) * 0.15;
  }
  if (annualTaxable > 1200000) {
    annualTax += Math.min(annualTaxable - 1200000, 300000) * 0.2;
  }
  if (annualTaxable > 1500000) {
    annualTax += (annualTaxable - 1500000) * 0.3;
  }

  const withCess = annualTax * 1.04;
  return Math.round(withCess / 12);
};

const getEmployeePayableDays = async (employeeId, monthPrefix, totalWorkingDays = 30) => {
  const [yrStr, moStr] = monthPrefix.split("-");
  const yr = parseInt(yrStr, 10);
  const mo = parseInt(moStr, 10);
  const daysInMonth = !isNaN(yr) && !isNaN(mo) ? new Date(yr, mo, 0).getDate() : 30;
  const monthStartStr = `${monthPrefix}-01`;
  const monthEndStr = `${monthPrefix}-${String(daysInMonth).padStart(2, "0")}`;

  const [attendanceRecords, approvedLeaves] = await Promise.all([
    AttendanceModel.find({
      employee: employeeId,
      date: { $regex: `^${monthPrefix}` },
    })
      .select("status")
      .lean(),
    LeaveModel.find({
      employee: employeeId,
      status: "Approved",
      isDeleted: { $ne: true },
      fromDate: { $lte: monthEndStr },
      toDate: { $gte: monthStartStr },
    })
      .populate("leaveType", "leaveTypeName isPaid")
      .lean(),
  ]);

  let unpaidLeaveDays = 0;
  for (const lv of approvedLeaves || []) {
    const lvName = String(lv.leaveType?.leaveTypeName || lv.leaveTypeName || "");
    const isUnpaid = lv.leaveType?.isPaid === false || /unpaid|lop|loss of pay/i.test(lvName);
    if (!isUnpaid) continue;

    if (lv.isHalfDay) {
      unpaidLeaveDays += 0.5;
      continue;
    }

    const start = lv.fromDate > monthStartStr ? lv.fromDate : monthStartStr;
    const end = lv.toDate < monthEndStr ? lv.toDate : monthEndStr;
    const startDate = new Date(`${start}T00:00:00Z`);
    const endDate = new Date(`${end}T00:00:00Z`);
    if (!isNaN(startDate.getTime()) && !isNaN(endDate.getTime()) && endDate >= startDate) {
      unpaidLeaveDays += Math.round((endDate - startDate) / (1000 * 60 * 60 * 24)) + 1;
    }
  }

  let daysWorked = totalWorkingDays;
  if (attendanceRecords && attendanceRecords.length >= 15) {
    let presentCount = 0;
    attendanceRecords.forEach((att) => {
      if (["Present", "Late", "Regularized"].includes(att.status)) {
        presentCount += 1;
      } else if (att.status === "Half Day") {
        presentCount += 0.5;
      }
    });
    daysWorked = Math.min(totalWorkingDays, Math.max(0, Math.round(presentCount - unpaidLeaveDays)));
  } else {
    let explicitAbsent = 0;
    (attendanceRecords || []).forEach((att) => {
      if (att.status === "Absent") explicitAbsent += 1;
      else if (att.status === "Half Day") explicitAbsent += 0.5;
    });
    daysWorked = Math.min(
      totalWorkingDays,
      Math.max(0, Math.round(totalWorkingDays - explicitAbsent - unpaidLeaveDays))
    );
  }

  return { daysWorked, totalWorkingDays, unpaidLeaveDays };
};

const getPayrollDropdownOptions = async (selectedYear = null) => {
  const currentYear = new Date().getFullYear();
  const baseYear = selectedYear && !isNaN(Number(selectedYear)) ? Number(selectedYear) : currentYear;

  const [activeDepartments, existingYears, existingCycles, attendanceDates] = await Promise.all([
    DepartmentModel.find({ isDeleted: false })
      .select("_id departmentName status")
      .sort({ departmentName: 1 })
      .lean(),
    PayrollRunModel.distinct("year"),
    PayrollRunModel.distinct("cycle"),
    AttendanceModel.distinct("date"),
  ]);

  const departments = [
    { _id: "all", departmentName: "All Departments" },
    ...activeDepartments.map((d) => ({
      _id: d._id,
      departmentName: d.departmentName,
    })),
  ];

  const yearSet = new Set([currentYear, baseYear]);
  (existingYears || []).forEach((y) => {
    const num = Number(y);
    if (!isNaN(num) && num > 1900) yearSet.add(num);
  });
  (attendanceDates || []).forEach((d) => {
    const yr = Number(String(d || "").slice(0, 4));
    if (!isNaN(yr) && yr > 1900) yearSet.add(yr);
  });
  const years = Array.from(yearSet).sort((a, b) => b - a);

  const cycleSet = new Set(MONTH_NAMES.map((m) => `${m} ${baseYear}`));
  (existingCycles || []).forEach((c) => {
    if (c && typeof c === "string" && c.trim()) {
      cycleSet.add(c.trim());
    }
  });
  const cycles = Array.from(cycleSet);

  return {
    departments,
    months: MONTH_NAMES,
    years,
    cycles,
  };
};

const getOrCreatePayrollSetting = async (userId = null) => {
  let settings = await PayrollSettingModel.findOne().populate(
    "updatedBy",
    "name firstName lastName email role"
  );

  if (!settings) {
    settings = await PayrollSettingModel.create({
      updatedBy: userId,
    });
  }

  return settings;
};

const formatSettingsResponse = (settings) => {
  const plain = settings.toObject ? settings.toObject() : { ...settings };
  return {
    ...plain,
    dropdownOptions: {
      payFrequency: PAY_FREQUENCY_OPTIONS,
      calculateOnBasis: CALCULATION_BASIS_OPTIONS,
      salaryPayoutDate: SALARY_PAYOUT_OPTIONS,
      attendanceCutoffDate: ATTENDANCE_CUTOFF_OPTIONS,
    },
  };
};

export const computeSalaryForEmployee = (monthlySalary, settings, options = {}) => {
  const {
    daysWorked = null,
    totalWorkingDays = 22,
    unpaidLeaveDays = null,
    includePt = true,
    includeTds = true,
    basicSalaryPercentage = null,
    hraPercentage = null,
  } = options;

  const validMonthlySalary = Number(monthlySalary) > 0 ? Number(monthlySalary) : 0;
  const annualCtc = validMonthlySalary * 12;

  const basicSalaryPercent = basicSalaryPercentage ?? (settings?.salaryComponents?.basicSalaryPercentage ?? 50);
  const hraPercent = hraPercentage ?? (settings?.salaryComponents?.hraPercentage ?? 40);

  const basicSalary = Math.round((validMonthlySalary * basicSalaryPercent) / 100);
  const hra = Math.round((basicSalary * hraPercent) / 100);
  let specialAllowance = validMonthlySalary - (basicSalary + hra);
  if (specialAllowance < 0) specialAllowance = 0;

  const pfSettings = settings?.statutoryCompliance?.providentFund;
  let providentFund = 0;
  let providentFundEmployer = 0;
  if (validMonthlySalary > 0 && pfSettings?.enabled) {
    const pfRate = (pfSettings.employeeContributionRate ?? 12) / 100;
    const pfEmployerRate = (pfSettings.employerContributionRate ?? 12) / 100;
    providentFund = Math.round(basicSalary * pfRate);
    providentFundEmployer = Math.round(basicSalary * pfEmployerRate);
  }

  const esiSettings = settings?.statutoryCompliance?.employeeStateInsurance;
  let employeeStateInsurance = 0;
  let employeeStateInsuranceEmployer = 0;
  const wageCeiling = esiSettings?.wageCeiling ?? 21000;
  if (validMonthlySalary > 0 && esiSettings?.enabled && validMonthlySalary <= wageCeiling) {
    const esiRate = (esiSettings.employeeContributionRate ?? 0.75) / 100;
    const esiEmployerRate = (esiSettings.employerContributionRate ?? 3.25) / 100;
    employeeStateInsurance = Math.round(validMonthlySalary * esiRate);
    employeeStateInsuranceEmployer = Math.round(validMonthlySalary * esiEmployerRate);
  }

  const ptSettings = settings?.statutoryCompliance?.professionalTax;
  let professionalTax = 0;
  if (validMonthlySalary > 0 && includePt && ptSettings?.enabled) {
    professionalTax = ptSettings.monthlyAmount ?? 200;
  }

  const tdsSettings = settings?.statutoryCompliance?.taxDeductedAtSource;
  let taxDeductedAtSource = 0;
  if (validMonthlySalary > 0 && includeTds && tdsSettings?.enabled) {
    taxDeductedAtSource = calculateMonthlyTdsFromSlabs(validMonthlySalary);
  }

  let leaveDeductions = 0;
  let calcUnpaidDays = 0;
  if (unpaidLeaveDays !== null) {
    calcUnpaidDays = Math.max(0, unpaidLeaveDays);
  } else if (daysWorked !== null && totalWorkingDays > 0) {
    calcUnpaidDays = Math.max(0, totalWorkingDays - daysWorked);
  }

  if (calcUnpaidDays > 0 && totalWorkingDays > 0) {
    leaveDeductions = Math.round((validMonthlySalary / totalWorkingDays) * calcUnpaidDays);
  }

  const totalDeductions =
    providentFund +
    employeeStateInsurance +
    professionalTax +
    taxDeductedAtSource +
    leaveDeductions;

  const netPay = validMonthlySalary - totalDeductions;

  return {
    annualCtc,
    monthlySalary: validMonthlySalary,
    grossPay: validMonthlySalary,
    earnings: {
      basicSalary,
      hra,
      specialAllowance,
      otherAllowances: 0,
    },
    deductions: {
      providentFund,
      providentFundEmployer,
      employeeStateInsurance,
      employeeStateInsuranceEmployer,
      professionalTax,
      taxDeductedAtSource,
      leaveDeductions,
      totalDeductions,
    },
    netPay,
    percentages: {
      basicSalaryPercent,
      hraPercent,
    },
    payoutDate: settings?.payCycleAndSchedule?.salaryPayoutDate || "1st of next month",
  };
};

export class PayrollController {
  static async getPayrollSettings(req, res) {
    try {
      const settings = await getOrCreatePayrollSetting(req.user?._id);
      return sendSuccessResponse(
        res,
        "Payroll settings fetched successfully",
        formatSettingsResponse(settings)
      );
    } catch (error) {
      console.error("Get Payroll Settings Error:", error);
      return sendErrorResponse(res, 500, "Failed to fetch payroll settings", error);
    }
  }

  static async updatePayrollSettings(req, res) {
    try {
      const settings = await getOrCreatePayrollSetting(req.user?._id);
      const {
        payCycleAndSchedule,
        payCycle,
        statutoryCompliance,
        salaryComponents,
        salaryStructure,
        approvalAndSecurity,
        approvalPolicies,

        payFrequency,
        calculateOnBasis,
        salaryPayoutDate,
        attendanceCutoffDate,

        providentFund,
        enableProvidentFund,
        pf,

        employeeStateInsurance,
        enableESI,
        esi,

        professionalTax,
        enablePT,
        pt,

        taxDeductedAtSource,
        enableTDS,
        tds,

        basicSalaryPercentage,
        hraPercentage,
        specialAllowancePercentage,

        multiLevelAuthorization,
        enableMultiLevelAuthorization,

        autoLockApprovedPayrollRuns,
        enableAutoLockApprovedPayrollRuns,
      } = req.body;

      const payCycleData = payCycleAndSchedule || payCycle || {};
      const targetFrequency = payCycleData.payFrequency ?? payFrequency;
      if (targetFrequency !== undefined) {
        if (!PAY_FREQUENCY_OPTIONS.includes(targetFrequency)) {
          return sendBadRequestResponse(
            res,
            `Invalid pay frequency. Allowed: ${PAY_FREQUENCY_OPTIONS.join(", ")}`
          );
        }
        settings.payCycleAndSchedule.payFrequency = targetFrequency;
      }

      const targetBasis = payCycleData.calculateOnBasis ?? calculateOnBasis;
      if (targetBasis !== undefined) {
        if (!CALCULATION_BASIS_OPTIONS.includes(targetBasis)) {
          return sendBadRequestResponse(
            res,
            `Invalid calculation basis. Allowed: ${CALCULATION_BASIS_OPTIONS.join(", ")}`
          );
        }
        settings.payCycleAndSchedule.calculateOnBasis = targetBasis;
      }

      const targetPayoutDate =
        payCycleData.salaryPayoutDate ?? salaryPayoutDate;
      if (targetPayoutDate !== undefined && String(targetPayoutDate).trim()) {
        settings.payCycleAndSchedule.salaryPayoutDate = String(
          targetPayoutDate
        ).trim();
      }

      const targetCutoffDate =
        payCycleData.attendanceCutoffDate ?? attendanceCutoffDate;
      if (targetCutoffDate !== undefined && String(targetCutoffDate).trim()) {
        settings.payCycleAndSchedule.attendanceCutoffDate = String(
          targetCutoffDate
        ).trim();
      }

      const statutoryData = statutoryCompliance || {};

      const pfInput =
        statutoryData.providentFund ??
        providentFund ??
        enableProvidentFund ??
        pf;
      if (pfInput !== undefined) {
        if (typeof pfInput === "boolean") {
          settings.statutoryCompliance.providentFund.enabled = pfInput;
        } else if (typeof pfInput === "object" && pfInput !== null) {
          if (pfInput.enabled !== undefined) {
            settings.statutoryCompliance.providentFund.enabled = Boolean(
              pfInput.enabled
            );
          }
          if (pfInput.employeeContributionRate !== undefined) {
            settings.statutoryCompliance.providentFund.employeeContributionRate =
              Number(pfInput.employeeContributionRate);
          }
          if (pfInput.employerContributionRate !== undefined) {
            settings.statutoryCompliance.providentFund.employerContributionRate =
              Number(pfInput.employerContributionRate);
          }
        }
      }

      const esiInput =
        statutoryData.employeeStateInsurance ??
        employeeStateInsurance ??
        enableESI ??
        esi;
      if (esiInput !== undefined) {
        if (typeof esiInput === "boolean") {
          settings.statutoryCompliance.employeeStateInsurance.enabled = esiInput;
        } else if (typeof esiInput === "object" && esiInput !== null) {
          if (esiInput.enabled !== undefined) {
            settings.statutoryCompliance.employeeStateInsurance.enabled =
              Boolean(esiInput.enabled);
          }
          if (esiInput.employeeContributionRate !== undefined) {
            settings.statutoryCompliance.employeeStateInsurance.employeeContributionRate =
              Number(esiInput.employeeContributionRate);
          }
          if (esiInput.employerContributionRate !== undefined) {
            settings.statutoryCompliance.employeeStateInsurance.employerContributionRate =
              Number(esiInput.employerContributionRate);
          }
          if (esiInput.wageCeiling !== undefined) {
            settings.statutoryCompliance.employeeStateInsurance.wageCeiling =
              Number(esiInput.wageCeiling);
          }
        }
      }

      const ptInput =
        statutoryData.professionalTax ??
        professionalTax ??
        enablePT ??
        pt;
      if (ptInput !== undefined) {
        if (typeof ptInput === "boolean") {
          settings.statutoryCompliance.professionalTax.enabled = ptInput;
        } else if (typeof ptInput === "object" && ptInput !== null) {
          if (ptInput.enabled !== undefined) {
            settings.statutoryCompliance.professionalTax.enabled = Boolean(
              ptInput.enabled
            );
          }
          if (ptInput.monthlyAmount !== undefined) {
            settings.statutoryCompliance.professionalTax.monthlyAmount =
              Number(ptInput.monthlyAmount);
          }
        }
      }

      const tdsInput =
        statutoryData.taxDeductedAtSource ??
        taxDeductedAtSource ??
        enableTDS ??
        tds;
      if (tdsInput !== undefined) {
        if (typeof tdsInput === "boolean") {
          settings.statutoryCompliance.taxDeductedAtSource.enabled = tdsInput;
        } else if (typeof tdsInput === "object" && tdsInput !== null) {
          if (tdsInput.enabled !== undefined) {
            settings.statutoryCompliance.taxDeductedAtSource.enabled = Boolean(
              tdsInput.enabled
            );
          }
        }
      }

      const salaryData = salaryComponents || salaryStructure || {};
      const targetBasic =
        salaryData.basicSalaryPercentage ?? basicSalaryPercentage;
      if (targetBasic !== undefined) {
        const val = Number(targetBasic);
        if (isNaN(val) || val < 0 || val > 100) {
          return sendBadRequestResponse(
            res,
            "Basic Salary percentage must be between 0 and 100"
          );
        }
        settings.salaryComponents.basicSalaryPercentage = val;
      }

      const targetHra = salaryData.hraPercentage ?? hraPercentage;
      if (targetHra !== undefined) {
        const val = Number(targetHra);
        if (isNaN(val) || val < 0 || val > 100) {
          return sendBadRequestResponse(
            res,
            "HRA percentage must be between 0 and 100"
          );
        }
        settings.salaryComponents.hraPercentage = val;
      }

      const targetSpecial =
        salaryData.specialAllowancePercentage ?? specialAllowancePercentage;
      if (targetSpecial !== undefined) {
        const val = Number(targetSpecial);
        if (!isNaN(val) && val >= 0 && val <= 100) {
          settings.salaryComponents.specialAllowancePercentage = val;
        }
      }

      const approvalData = approvalAndSecurity || approvalPolicies || {};

      const multiAuthInput =
        approvalData.multiLevelAuthorization ??
        multiLevelAuthorization ??
        enableMultiLevelAuthorization;
      if (multiAuthInput !== undefined) {
        if (typeof multiAuthInput === "boolean") {
          settings.approvalAndSecurity.multiLevelAuthorization.enabled =
            multiAuthInput;
        } else if (
          typeof multiAuthInput === "object" &&
          multiAuthInput !== null &&
          multiAuthInput.enabled !== undefined
        ) {
          settings.approvalAndSecurity.multiLevelAuthorization.enabled =
            Boolean(multiAuthInput.enabled);
        }
      }

      const autoLockInput =
        approvalData.autoLockApprovedPayrollRuns ??
        autoLockApprovedPayrollRuns ??
        enableAutoLockApprovedPayrollRuns;
      if (autoLockInput !== undefined) {
        if (typeof autoLockInput === "boolean") {
          settings.approvalAndSecurity.autoLockApprovedPayrollRuns.enabled =
            autoLockInput;
        } else if (
          typeof autoLockInput === "object" &&
          autoLockInput !== null &&
          autoLockInput.enabled !== undefined
        ) {
          settings.approvalAndSecurity.autoLockApprovedPayrollRuns.enabled =
            Boolean(autoLockInput.enabled);
        }
      }

      settings.updatedBy = req.user?._id || null;
      await settings.save();

      await recordAuditLog(req, {
        action: "Updated Payroll Settings",
        category: "Payroll",
        description: `Updated payroll cycle (${settings.payCycleAndSchedule?.payFrequency || "Monthly"}) and statutory rules`,
        targetResource: "Company Payroll Settings",
        diff: {
          before: "Previous Payroll Configuration",
          after: `Pay Frequency: ${settings.payCycleAndSchedule?.payFrequency || "Monthly"}, Basic: ${settings.salaryComponents?.basicSalaryPercentage || 40}%`,
        },
      });

      return sendSuccessResponse(
        res,
        "Payroll settings updated successfully",
        formatSettingsResponse(settings)
      );
    } catch (error) {
      console.error("Update Payroll Settings Error:", error);
      return sendErrorResponse(res, 500, "Failed to update payroll settings", error);
    }
  }

  static async calculateSalaryBreakdown(req, res) {
    try {
      const { ctc, annualCtc, monthlyCtc, isMonthly } = req.body;

      let yearlyCtc = 0;
      if (annualCtc !== undefined) {
        yearlyCtc = Number(annualCtc);
      } else if (monthlyCtc !== undefined) {
        yearlyCtc = Number(monthlyCtc) * 12;
      } else if (ctc !== undefined) {
        yearlyCtc = isMonthly ? Number(ctc) * 12 : Number(ctc);
      }

      if (!yearlyCtc || isNaN(yearlyCtc) || yearlyCtc <= 0) {
        return sendBadRequestResponse(
          res,
          "Please provide a valid numeric CTC (ctc, annualCtc, or monthlyCtc)"
        );
      }

      const settings = await getOrCreatePayrollSetting(req.user?._id);
      const monthlyGross = Math.round(yearlyCtc / 12);
      const computed = computeSalaryForEmployee(monthlyGross, settings);

      return sendSuccessResponse(res, "Salary breakdown calculated successfully", {
        summary: {
          annualCtc: yearlyCtc,
          monthlyCtc: monthlyGross,
          monthlyGrossSalary: monthlyGross,
          totalEmployeeDeductions: computed.deductions.totalDeductions,
          netTakeHomeSalary: computed.netPay,
        },
        earnings: {
          basicSalary: computed.earnings.basicSalary,
          hra: computed.earnings.hra,
          specialAllowance: computed.earnings.specialAllowance,
          grossMonthlySalary: monthlyGross,
        },
        deductions: {
          providentFund: {
            enabled: Boolean(settings.statutoryCompliance?.providentFund?.enabled),
            employeeShare: computed.deductions.providentFund,
            employerShare: computed.deductions.providentFundEmployer,
          },
          employeeStateInsurance: {
            enabled: Boolean(settings.statutoryCompliance?.employeeStateInsurance?.enabled),
            eligible: monthlyGross <= (settings.statutoryCompliance?.employeeStateInsurance?.wageCeiling || 21000),
            employeeShare: computed.deductions.employeeStateInsurance,
            employerShare: computed.deductions.employeeStateInsuranceEmployer,
          },
          professionalTax: {
            enabled: Boolean(settings.statutoryCompliance?.professionalTax?.enabled),
            amount: computed.deductions.professionalTax,
          },
          taxDeductedAtSource: {
            enabled: Boolean(settings.statutoryCompliance?.taxDeductedAtSource?.enabled),
            estimatedMonthlyTds: computed.deductions.taxDeductedAtSource,
          },
          totalDeductions: computed.deductions.totalDeductions,
        },
        appliedSettings: {
          payFrequency: settings.payCycleAndSchedule?.payFrequency,
          calculateOnBasis: settings.payCycleAndSchedule?.calculateOnBasis,
          salaryPayoutDate: settings.payCycleAndSchedule?.salaryPayoutDate,
          attendanceCutoffDate: settings.payCycleAndSchedule?.attendanceCutoffDate,
          basicSalaryPercentage: computed.percentages.basicSalaryPercent,
          hraPercentage: computed.percentages.hraPercent,
        },
      });
    } catch (error) {
      console.error("Calculate Salary Breakdown Error:", error);
      return sendErrorResponse(res, 500, "Failed to calculate salary breakdown", error);
    }
  }

  static async getSalaryStructures(req, res) {
    try {
      const { department, search } = req.query;
      const settings = await getOrCreatePayrollSetting(req.user?._id);

      const departments = await DepartmentModel.find({ isDeleted: false }).select("departmentName _id");

      const employeeFilter = {
        role: "employee",
        isUserDeleted: { $ne: true },
        employeeStatus: { $ne: "Terminated" },
      };

      const allEmployees = await UserModel.find(employeeFilter)
        .select("-password -otp")
        .populate("department", "departmentName")
        .populate("designation", "designationName level")
        .sort({ createdAt: 1 });

      const deptCounts = {};
      allEmployees.forEach((emp) => {
        const dName = emp.department?.departmentName || "General";
        deptCounts[dName] = (deptCounts[dName] || 0) + 1;
      });

      const departmentTabs = [
        {
          id: "all",
          name: "All Departments",
          count: allEmployees.length,
          isActive: !department || department.toLowerCase() === "all",
        },
      ];

      departments.forEach((dept) => {
        const count = deptCounts[dept.departmentName] || 0;
        departmentTabs.push({
          id: String(dept._id),
          name: dept.departmentName,
          count,
          isActive:
            department &&
            (department.toLowerCase() === dept.departmentName.toLowerCase() ||
              department === String(dept._id)),
        });
      });

      let filteredEmployees = [...allEmployees];
      if (department && department.toLowerCase() !== "all") {
        if (mongoose.Types.ObjectId.isValid(department)) {
          filteredEmployees = filteredEmployees.filter(
            (emp) => emp.department && String(emp.department._id) === String(department)
          );
        } else {
          filteredEmployees = filteredEmployees.filter(
            (emp) =>
              emp.department &&
              emp.department.departmentName.toLowerCase() === department.toLowerCase()
          );
        }
      }

      if (search && search.trim()) {
        const q = search.trim().toLowerCase();
        filteredEmployees = filteredEmployees.filter((emp) => {
          const role = (emp.designation?.designationName || emp.roleTitle || "").toLowerCase();
          const dName = (emp.department?.departmentName || "").toLowerCase();
          const empName = (emp.name || "").toLowerCase();
          const empId = (emp.employeeId || "").toLowerCase();
          return role.includes(q) || dName.includes(q) || empName.includes(q) || empId.includes(q);
        });
      }

      const componentsDistribution = {
        basicPay: 50,
        hraAllowance: 20,
        specialAllowance: 15,
        pfAndStatutory: 15,
      };

      const salaryStructures = filteredEmployees.map((emp, idx) => {
        const roleTitle =
          emp.designation?.designationName || emp.roleTitle || "Software Engineer";
        const deptName = emp.department?.departmentName || "Development";
        const grade = `Grade SB-${String(idx + 1).padStart(2, "0")}`;

        const monthlySalary = emp.salary && emp.salary > 0 ? emp.salary : 0;
        const annualCtc = monthlySalary * 12;

        const computed = computeSalaryForEmployee(
          monthlySalary,
          settings,
          getStandardCalcOptions(settings, { includeTds: false })
        );
        const totalDeductions = computed.deductions.totalDeductions;
        const estimatedMonthlyInHand = computed.netPay;

        return {
          id: emp._id,
          employeeId: emp.employeeId,
          employeeName: emp.name,
          avatarUrl: emp.avatarUrl,
          roleTitle,
          departmentName: deptName,
          departmentId: emp.department?._id || null,
          grade: `${deptName} • ${grade}`,
          annualCtcDisplay: `₹${annualCtc.toLocaleString("en-IN")} / yr`,
          annualCtc,
          monthlyCtc: monthlySalary,
          breakdown: {
            basicSalary: {
              label: "Basic Salary (50%)",
              percentage: 50,
              amount: computed.earnings.basicSalary,
            },
            hra: {
              label: "House Rent Allowance (HRA)",
              percentage: 20,
              amount: computed.earnings.hra,
            },
            specialAllowance: {
              label: "Special Allowance",
              percentage: 15,
              amount: computed.earnings.specialAllowance,
            },
            providentFund: {
              label: "Provident Fund (12%)",
              enabled: Boolean(settings.statutoryCompliance?.providentFund?.enabled),
              percentage: 12,
              amount: -computed.deductions.providentFund,
              isDeduction: true,
            },
            professionalTax: {
              label: "Professional Tax (PT)",
              enabled: Boolean(settings.statutoryCompliance?.professionalTax?.enabled),
              amount: -computed.deductions.professionalTax,
              isDeduction: true,
            },
          },
          totalDeductions,
          estimatedMonthlyInHand,
          estimatedMonthlyInHandDisplay: `₹${estimatedMonthlyInHand.toLocaleString("en-IN")}`,
        };
      });

      return sendSuccessResponse(res, "Salary structures fetched successfully", {
        componentsDistribution,
        departmentTabs,
        totalStructures: salaryStructures.length,
        salaryStructures,
      });
    } catch (error) {
      console.error("Get Salary Structures Error:", error);
      return sendErrorResponse(res, 500, "Failed to fetch salary structures", error);
    }
  }

  static async buildPreRunData(req) {
    const { cycle, month, year, department, search } = req.query;

    const {
      targetMonth,
      targetYear,
      monthIdx,
      monthPrefix,
      cycleName,
    } = normalizeCycleInput(cycle, month, year);

    const employeeFilter = {
      role: "employee",
      isUserDeleted: { $ne: true },
      employeeStatus: { $ne: "Terminated" },
    };

    let resolvedDeptId = null;
    if (department && department.toLowerCase() !== "all") {
      if (mongoose.Types.ObjectId.isValid(department)) {
        resolvedDeptId = department;
        employeeFilter.department = department;
      } else {
        const foundDept = await DepartmentModel.findOne({
          departmentName: new RegExp(`^${escapeRegex(department.trim())}$`, "i"),
          isDeleted: false,
        });
        if (foundDept) {
          resolvedDeptId = foundDept._id;
          employeeFilter.department = foundDept._id;
        }
      }
    }

    const runQuery = { cycle: cycleName };
    if (resolvedDeptId) {
      runQuery.$or = [{ department: resolvedDeptId }, { department: null }];
    }

    const daysInCalendarMonth = new Date(targetYear, monthIdx + 1, 0).getDate();
    const monthStartStr = `${monthPrefix}-01`;
    const monthEndStr = `${monthPrefix}-${String(daysInCalendarMonth).padStart(2, "0")}`;

    const [
      employees,
      settings,
      dropdowns,
      totalPayrollRuns,
      existingRuns,
      attendanceCountForMonth,
      pendingLeavesInMonth,
    ] = await Promise.all([
      UserModel.find(employeeFilter)
        .select("-password -otp")
        .populate("department", "departmentName")
        .populate("designation", "designationName")
        .sort({ createdAt: 1 }),
      getOrCreatePayrollSetting(req.user?._id),
      getPayrollDropdownOptions(targetYear),
      PayrollRunModel.countDocuments({}),
      PayrollRunModel.find(runQuery)
        .sort({ updatedAt: -1, createdAt: -1 })
        .lean(),
      AttendanceModel.countDocuments({
        date: { $regex: `^${monthPrefix}` },
      }),
      LeaveModel.countDocuments({
        isDeleted: { $ne: true },
        status: "Pending",
        fromDate: { $lte: monthEndStr },
        toDate: { $gte: monthStartStr },
      }),
    ]);

    const availableCyclesSet = new Set([
      ...MONTH_NAMES.map((m) => `${m} ${targetYear}`),
      ...(dropdowns?.cycles || []),
    ]);
    const availableCycles = Array.from(availableCyclesSet);

    const statusPriority = {
      Paid: 4,
      Generated: 3,
      Rejected: 2,
      Ready: 1,
    };
    const existingPayslipByEmp = new Map();
    let matchedRun = null;

    for (const r of existingRuns || []) {
      if (!matchedRun) {
        if (resolvedDeptId) {
          if (r.department && String(r.department) === String(resolvedDeptId)) {
            matchedRun = r;
          } else if (!r.department) {
            matchedRun = r;
          }
        } else if (!r.department) {
          matchedRun = r;
        }
      }
      for (const p of r.payslips || []) {
        const empKey = String(p.employee);
        const prev = existingPayslipByEmp.get(empKey);
        const prevScore = statusPriority[prev?.status] || 0;
        const nextScore = statusPriority[p.status] || 0;
        if (!prev || nextScore > prevScore) {
          existingPayslipByEmp.set(empKey, {
            ...p,
            payrollRunId: r._id,
          });
        }
      }
    }
    if (!matchedRun && existingRuns?.length) {
      matchedRun = existingRuns[0];
    }

    const totalWorkingDays = getCycleWorkingDays(targetYear, monthIdx, settings);

    let grossTotal = 0;
    let totalDeductions = 0;
    let netDisbursement = 0;
    let totalPf = 0;
    let totalEsi = 0;
    let totalPt = 0;
    let totalTds = 0;
    let totalLeaveDeductions = 0;

    const eligibleEmployees = (employees || []).filter((emp) =>
      isEmployeeEligibleForCycle(emp, targetYear, monthIdx)
    );

    const allCalculated = await Promise.all(
      eligibleEmployees.map(async (emp, idx) => {
        const deptName = emp.department?.departmentName || "General";
        const desigName = emp.designation?.designationName || "Employee";
        const monthlySalary = emp.salary && emp.salary > 0 ? emp.salary : 0;

        const { daysWorked, unpaidLeaveDays } = await getEmployeePayableDays(
          emp._id,
          monthPrefix,
          totalWorkingDays
        );

        const computed = computeSalaryForEmployee(
          monthlySalary,
          settings,
          getStandardCalcOptions(settings, {
            daysWorked,
            totalWorkingDays,
            unpaidLeaveDays,
          })
        );

        const empDeductions = computed.deductions.totalDeductions;
        const netPay = computed.netPay;
        const existingPayslip = existingPayslipByEmp.get(String(emp._id));

        return {
          _id: emp._id,
          employeeId: emp.employeeId || `EMP${String(idx + 1).padStart(3, "0")}`,
          name: emp.name,
          avatarUrl: emp.avatarUrl,
          department: deptName,
          departmentId: emp.department?._id || null,
          designation: desigName,
          days: `${daysWorked}/${totalWorkingDays}`,
          daysWorked,
          totalWorkingDays,
          grossPay: monthlySalary,
          deductions: empDeductions,
          netPay,
          status: existingPayslip?.status || "Ready",
          payslipId: existingPayslip?._id || null,
          payrollRunId: existingPayslip?.payrollRunId || matchedRun?._id || null,
          breakdown: {
            basicSalary: computed.earnings.basicSalary,
            hra: computed.earnings.hra,
            specialAllowance: computed.earnings.specialAllowance,
            pf: computed.deductions.providentFund,
            esi: computed.deductions.employeeStateInsurance,
            pt: computed.deductions.professionalTax,
            tds: computed.deductions.taxDeductedAtSource,
            leaveDeduction: computed.deductions.leaveDeductions,
          },
        };
      })
    );

    let calculatedEmployees = allCalculated;
    if (search && String(search).trim()) {
      const q = String(search).trim().toLowerCase();
      calculatedEmployees = allCalculated.filter(
        (emp) =>
          (emp.name || "").toLowerCase().includes(q) ||
          (emp.employeeId || "").toLowerCase().includes(q) ||
          (emp.department || "").toLowerCase().includes(q) ||
          (emp.designation || "").toLowerCase().includes(q)
      );
    }

    let executedEmployeesCount = 0;
    let pendingEmployeesCount = 0;

    calculatedEmployees.forEach((emp) => {
      grossTotal += emp.grossPay || 0;
      totalDeductions += emp.deductions || 0;
      netDisbursement += emp.netPay || 0;
      totalPf += emp.breakdown?.pf || 0;
      totalEsi += emp.breakdown?.esi || 0;
      totalPt += emp.breakdown?.pt || 0;
      totalTds += emp.breakdown?.tds || 0;
      totalLeaveDeductions += emp.breakdown?.leaveDeduction || 0;
      if (emp.status === "Ready") pendingEmployeesCount += 1;
      else executedEmployeesCount += 1;
    });

    const indicators = {
      attendanceSynchronized: attendanceCountForMonth > 0 || Boolean(matchedRun),
      leavesAccounted: pendingLeavesInMonth === 0,
      taxSlabsCalculated:
        Boolean(settings) &&
        calculatedEmployees.some((e) => e.grossPay > 0) &&
        Boolean(
          settings.statutoryCompliance?.providentFund?.enabled ||
          settings.statutoryCompliance?.employeeStateInsurance?.enabled ||
          settings.statutoryCompliance?.professionalTax?.enabled ||
          settings.statutoryCompliance?.taxDeductedAtSource?.enabled
        ),
    };

    return {
      cycle: cycleName,
      month: targetMonth,
      year: targetYear,
      isPayrollExecuted: Boolean(matchedRun),
      existingRunId: matchedRun?._id || null,
      existingRunStatus: matchedRun?.status || null,
      availableCycles,
      dropdowns,
      indicators,
      summary: {
        grossTotal,
        totalDeductions,
        netDisbursement,
        totalEmployees: calculatedEmployees.length,
        executedEmployeesCount,
        pendingEmployeesCount,
        totalPayrollRuns,
        totalPf,
        totalEsi,
        totalPt,
        totalTds,
        totalLeaveDeductions,
        grossTotalDisplay: `₹${grossTotal.toLocaleString("en-IN")}`,
        totalDeductionsDisplay: `₹${totalDeductions.toLocaleString("en-IN")}`,
        netDisbursementDisplay: `₹${netDisbursement.toLocaleString("en-IN")}`,
      },
      employees: calculatedEmployees,
    };
  }

  static async getPreRunCalculations(req, res) {
    try {
      const data = await PayrollController.buildPreRunData(req);
      return sendSuccessResponse(res, "Pre-run calculations fetched successfully", data);
    } catch (error) {
      console.error("Get Pre-Run Calculations Error:", error);
      return sendErrorResponse(res, 500, "Failed to calculate pre-run payroll", error);
    }
  }

  static async getSalarySetup(req, res) {
    try {
      const data = await PayrollController.buildPreRunData(req);
      return sendSuccessResponse(res, "Salary setup data fetched successfully", {
        cycle: data.cycle,
        availableCycles: data.availableCycles,
        departments: data.dropdowns?.departments || [],
        indicators: data.indicators,
        summary: {
          totalEmployees: data.summary.totalEmployees,
          grossTotal: data.summary.grossTotal,
          totalDeductions: data.summary.totalDeductions,
          netDisbursement: data.summary.netDisbursement,
          grossTotalDisplay: data.summary.grossTotalDisplay,
          totalDeductionsDisplay: data.summary.totalDeductionsDisplay,
          netDisbursementDisplay: data.summary.netDisbursementDisplay,
          totalPayrollRuns: data.summary.totalPayrollRuns,
        },
        employees: data.employees.map((emp) => ({
          _id: emp._id,
          employeeId: emp.employeeId,
          name: emp.name,
          avatarUrl: emp.avatarUrl,
          designation: emp.designation,
          department: emp.department,
          days: emp.days,
          grossPay: emp.grossPay,
          deductions: emp.deductions,
          pf: emp.breakdown?.pf || 0,
          leaveDeduction: emp.breakdown?.leaveDeduction || 0,
          netPay: emp.netPay,
          status: emp.status,
        })),
      });
    } catch (error) {
      console.error("Get Salary Setup Error:", error);
      return sendErrorResponse(res, 500, "Failed to fetch salary setup data", error);
    }
  }

  static async executeMonthlyPayroll(req, res) {
    try {
      const {
        cycle,
        month,
        year,
        departmentId,
        department,
        search,
      } = { ...req.query, ...req.body };

      const {
        targetMonth,
        targetYear,
        monthIdx,
        monthPrefix,
        cycleName,
      } = normalizeCycleInput(cycle, month, year);

      const rawDept = departmentId || department || "";
      const deptStr = String(rawDept).trim();
      let resolvedDepartmentId = null;
      let resolvedDepartmentName = "All Departments";

      if (
        deptStr &&
        deptStr.toLowerCase() !== "all" &&
        deptStr.toLowerCase() !== "all departments"
      ) {
        if (mongoose.Types.ObjectId.isValid(deptStr)) {
          const foundDept = await DepartmentModel.findOne({
            _id: deptStr,
            isDeleted: false,
          }).select("_id departmentName");
          if (!foundDept) {
            return sendBadRequestResponse(res, "Selected department not found");
          }
          resolvedDepartmentId = foundDept._id;
          resolvedDepartmentName = foundDept.departmentName;
        } else {
          const foundDept = await DepartmentModel.findOne({
            departmentName: new RegExp(`^${escapeRegex(deptStr)}$`, "i"),
            isDeleted: false,
          }).select("_id departmentName");
          if (!foundDept) {
            return sendBadRequestResponse(res, `Department '${deptStr}' not found`);
          }
          resolvedDepartmentId = foundDept._id;
          resolvedDepartmentName = foundDept.departmentName;
        }
      }

      const existingRun = await PayrollRunModel.findOne({
        cycle: cycleName,
        department: resolvedDepartmentId,
      });

      const employeeFilter = {
        role: "employee",
        isUserDeleted: { $ne: true },
        employeeStatus: { $ne: "Terminated" },
      };
      if (resolvedDepartmentId) {
        employeeFilter.department = resolvedDepartmentId;
      }

      const trimmedSearch = search && typeof search === "string" ? search.trim() : "";
      if (trimmedSearch) {
        const searchRegex = new RegExp(escapeRegex(trimmedSearch), "i");
        employeeFilter.$or = [
          { name: searchRegex },
          { firstName: searchRegex },
          { lastName: searchRegex },
          { employeeId: searchRegex },
        ];
      }

      const allMatchedEmployees = await UserModel.find(employeeFilter)
        .select("-password -otp")
        .populate("department", "departmentName")
        .populate("designation", "designationName")
        .sort({ createdAt: 1 });

      const employees = (allMatchedEmployees || []).filter((emp) =>
        isEmployeeEligibleForCycle(emp, targetYear, monthIdx)
      );

      if (!employees || employees.length === 0) {
        return sendBadRequestResponse(
          res,
          `No eligible employees found for ${cycleName}. Employees joined after ${cycleName} cannot be included.`
        );
      }

      const settings = await getOrCreatePayrollSetting(req.user?._id);

      const existingPayslipStatusByEmp = new Map();
      (existingRun?.payslips || []).forEach((p) => {
        existingPayslipStatusByEmp.set(String(p.employee), p.status);
      });

      const totalWorkingDays = getCycleWorkingDays(targetYear, monthIdx, settings);
      let grossTotal = 0;
      let totalDeductions = 0;
      let netDisbursement = 0;

      const payslips = await Promise.all(
        employees.map(async (emp, idx) => {
          const deptName = emp.department?.departmentName || "General";
          const desigName = emp.designation?.designationName || "Employee";
          const grade = `Grade SB-${String(idx + 1).padStart(2, "0")}`;
          const monthlySalary = emp.salary && emp.salary > 0 ? emp.salary : 0;

          const { daysWorked, unpaidLeaveDays } = await getEmployeePayableDays(
            emp._id,
            monthPrefix,
            totalWorkingDays
          );

          const computed = computeSalaryForEmployee(
            monthlySalary,
            settings,
            getStandardCalcOptions(settings, {
              daysWorked,
              totalWorkingDays,
              unpaidLeaveDays,
            })
          );

          const empDeductions = computed.deductions.totalDeductions;
          const netPay = computed.netPay;
          const priorStatus = existingPayslipStatusByEmp.get(String(emp._id));

          grossTotal += monthlySalary;
          totalDeductions += empDeductions;
          netDisbursement += netPay;

          return {
            employee: emp._id,
            employeeId: emp.employeeId || `EMP${String(idx + 1).padStart(3, "0")}`,
            name: emp.name,
            avatarUrl: emp.avatarUrl,
            department: deptName,
            departmentId: emp.department?._id || null,
            designation: desigName,
            designationId: emp.designation?._id || null,
            grade,
            cycle: cycleName,
            month: targetMonth,
            year: targetYear,
            days: `${daysWorked}/${totalWorkingDays}`,
            workingDays: totalWorkingDays,
            payableDays: daysWorked,
            annualCtc: computed.annualCtc,
            grossPay: monthlySalary,
            earnings: {
              basicSalary: computed.earnings.basicSalary,
              hra: computed.earnings.hra,
              specialAllowance: computed.earnings.specialAllowance,
              otherAllowances: 0,
            },
            deductions: {
              providentFund: computed.deductions.providentFund,
              professionalTax: computed.deductions.professionalTax,
              employeeStateInsurance: computed.deductions.employeeStateInsurance,
              taxDeductedAtSource: computed.deductions.taxDeductedAtSource,
              leaveDeductions: computed.deductions.leaveDeductions,
              totalDeductions: empDeductions,
            },
            netPay,
            status: priorStatus === "Paid" ? "Paid" : "Generated",
            bankDetails: emp.salaryDetails
              ? {
                paymentMethod: emp.salaryDetails.paymentMethod || "Bank Transfer",
                bankName: emp.salaryDetails.bankName || "",
                accountNumber: emp.salaryDetails.accountNumber || "",
                ifscCode: emp.salaryDetails.ifscCode || "",
              }
              : undefined,
            payoutDate: computed.payoutDate,
          };
        })
      );

      const finalStatus =
        req.body.status && ["Draft", "Ready", "Completed"].includes(req.body.status)
          ? req.body.status
          : "Completed";

      let payrollRunDoc;
      if (existingRun) {
        existingRun.department = resolvedDepartmentId;
        existingRun.departmentName = resolvedDepartmentName;
        existingRun.grossTotal = grossTotal;
        existingRun.totalDeductions = totalDeductions;
        existingRun.netDisbursement = netDisbursement;
        existingRun.totalEmployees = payslips.length;
        existingRun.status = finalStatus;
        existingRun.executedBy = req.user?._id || null;
        existingRun.executedAt = new Date();
        existingRun.payslips = payslips;
        payrollRunDoc = await existingRun.save();
      } else {
        payrollRunDoc = await PayrollRunModel.create({
          cycle: cycleName,
          month: targetMonth,
          year: targetYear,
          department: resolvedDepartmentId,
          departmentName: resolvedDepartmentName,
          grossTotal,
          totalDeductions,
          netDisbursement,
          totalEmployees: payslips.length,
          status: finalStatus,
          executedBy: req.user?._id || null,
          executedAt: new Date(),
          payslips,
        });
      }

      await recordAuditLog(req, {
        action: "Executed Monthly Payroll",
        category: "Payroll",
        description: `Executed payroll run for ${cycleName} with ${payslips.length} employees`,
        targetResource: cycleName,
        diff: {
          before: "Pending",
          after: `Gross: ₹${grossTotal}, Net: ₹${netDisbursement}, Payslips: ${payslips.length}`,
        },
      });

      for (const p of payslips) {
        notifyUser(p.employee, {
          title: "Monthly Salary Processed",
          message: `Your salary for ${cycleName} has been processed. Net Pay: ₹${Number(p.netPay).toLocaleString("en-IN")}.`,
          category: "Payroll",
          type: "PAYSLIP_GENERATED",
          sender: req.user?._id,
          referenceId: payrollRunDoc._id,
          referenceModel: "PayrollRun",
        }).catch(() => { });
      }

      await notifyAdmins({
        title: "Monthly Payroll Completed",
        message: `Payroll run for ${cycleName} was executed. Total net payout: ₹${Number(netDisbursement || 0).toLocaleString("en-IN")} across ${payslips.length} employees.`,
        category: "Payroll",
        type: "PAYROLL_RUN_COMPLETED",
        sender: req.user?._id,
        referenceId: payrollRunDoc._id,
        referenceModel: "PayrollRun",
      }).catch(() => { });

      const dropdowns = await getPayrollDropdownOptions(targetYear);
      const payrollRunResponse = {
        ...(payrollRunDoc.toObject ? payrollRunDoc.toObject() : payrollRunDoc),
        dropdowns,
      };

      return sendSuccessResponse(
        res,
        `Payroll for ${cycleName} generated successfully. ${payslips.length} payslips created.`,
        payrollRunResponse
      );
    } catch (error) {
      console.error("Execute Monthly Payroll Error:", error);
      return sendErrorResponse(res, 500, "Failed to execute monthly payroll", error);
    }
  }

  static async generatePayslip(req, res) {
    try {
      const { employeeId, cycle, month, year } = req.body;
      if (!employeeId) {
        return sendBadRequestResponse(res, "Employee ID is required");
      }

      if (!mongoose.Types.ObjectId.isValid(employeeId)) {
        return sendBadRequestResponse(res, "Invalid employee ID");
      }

      const settings = await getOrCreatePayrollSetting(req.user?._id);

      const {
        targetMonth,
        targetYear,
        monthIdx,
        monthPrefix,
        cycleName,
      } = normalizeCycleInput(cycle, month, year);

      const employee = await UserModel.findById(employeeId)
        .select("-password -otp")
        .populate("department", "departmentName")
        .populate("designation", "designationName");

      if (!employee || employee.isUserDeleted) {
        return sendBadRequestResponse(res, "Employee not found");
      }

      if (!isEmployeeEligibleForCycle(employee, targetYear, monthIdx)) {
        const joinedStr = parseEmployeeJoiningDateStr(employee);
        return sendBadRequestResponse(
          res,
          `Cannot generate payslip for ${cycleName}. Employee joined on ${joinedStr || "a later date"}.`
        );
      }

      const totalWorkingDays = getCycleWorkingDays(targetYear, monthIdx, settings);
      const { daysWorked, unpaidLeaveDays } = await getEmployeePayableDays(
        employee._id,
        monthPrefix,
        totalWorkingDays
      );

      const monthlySalary = employee.salary && employee.salary > 0 ? employee.salary : 0;
      const computed = computeSalaryForEmployee(
        monthlySalary,
        settings,
        getStandardCalcOptions(settings, {
          daysWorked,
          totalWorkingDays,
          unpaidLeaveDays,
        })
      );

      const payslipData = {
        employee: employee._id,
        employeeId: employee.employeeId,
        name: employee.name,
        avatarUrl: employee.avatarUrl,
        department: employee.department?.departmentName || "General",
        departmentId: employee.department?._id || null,
        designation: employee.designation?.designationName || "Employee",
        designationId: employee.designation?._id || null,
        grade: "Grade SB-01",
        cycle: cycleName,
        month: targetMonth,
        year: targetYear,
        days: `${daysWorked}/${totalWorkingDays}`,
        workingDays: totalWorkingDays,
        payableDays: daysWorked,
        annualCtc: computed.annualCtc,
        grossPay: computed.grossPay,
        earnings: {
          basicSalary: computed.earnings.basicSalary,
          hra: computed.earnings.hra,
          specialAllowance: computed.earnings.specialAllowance,
          otherAllowances: 0,
        },
        deductions: {
          providentFund: computed.deductions.providentFund,
          professionalTax: computed.deductions.professionalTax,
          employeeStateInsurance: computed.deductions.employeeStateInsurance,
          taxDeductedAtSource: computed.deductions.taxDeductedAtSource,
          leaveDeductions: computed.deductions.leaveDeductions,
          totalDeductions: computed.deductions.totalDeductions,
        },
        netPay: computed.netPay,
        status: "Generated",
        bankDetails: employee.salaryDetails
          ? {
            paymentMethod: employee.salaryDetails.paymentMethod || "Bank Transfer",
            bankName: employee.salaryDetails.bankName || "",
            accountNumber: employee.salaryDetails.accountNumber || "",
            ifscCode: employee.salaryDetails.ifscCode || "",
          }
          : undefined,
        payoutDate: computed.payoutDate,
        generatedAt: new Date(),
      };

      const existingRun = await PayrollRunModel.findOne({
        cycle: cycleName,
        $or: [
          { department: null },
          ...(employee.department?._id ? [{ department: employee.department._id }] : []),
        ],
      }).sort({ department: 1, updatedAt: -1, createdAt: -1 });

      let savedPayslipResponse = payslipData;
      if (existingRun) {
        const existingIdx = existingRun.payslips.findIndex(
          (p) => String(p.employee) === String(employee._id)
        );
        if (existingIdx >= 0) {
          const prevStatus = existingRun.payslips[existingIdx].status;
          payslipData.status = prevStatus === "Paid" ? "Paid" : "Generated";
          payslipData.grade = existingRun.payslips[existingIdx].grade || payslipData.grade;
          existingRun.payslips[existingIdx] = {
            ...existingRun.payslips[existingIdx].toObject(),
            ...payslipData,
          };
        } else {
          payslipData.grade = `Grade SB-${String(existingRun.payslips.length + 1).padStart(2, "0")}`;
          existingRun.payslips.push(payslipData);
        }

        let newGross = 0;
        let newDeductions = 0;
        let newNet = 0;
        existingRun.payslips.forEach((p) => {
          newGross += p.grossPay || 0;
          newDeductions += p.deductions?.totalDeductions || 0;
          newNet += p.netPay || 0;
        });
        existingRun.grossTotal = newGross;
        existingRun.totalDeductions = newDeductions;
        existingRun.netDisbursement = newNet;
        existingRun.totalEmployees = existingRun.payslips.length;
        await existingRun.save();

        const updatedEntry = existingRun.payslips.find(
          (p) => String(p.employee) === String(employee._id)
        );
        if (updatedEntry) {
          savedPayslipResponse = updatedEntry;
        }
      }

      notifyUser(employee._id, {
        title: "Payslip Generated",
        message: `Your payslip for ${cycleName} has been generated. Net Pay: ₹${computed.netPay.toLocaleString("en-IN")}.`,
        category: "Payroll",
        type: "PAYSLIP_GENERATED",
        sender: req.user?._id,
        referenceId: existingRun?._id || employee._id,
        referenceModel: existingRun ? "PayrollRun" : "User",
      }).catch(() => { });

      return sendSuccessResponse(res, "Payslip generated successfully", savedPayslipResponse);
    } catch (error) {
      console.error("Generate Payslip Error:", error);
      return sendErrorResponse(res, 500, "Failed to generate payslip", error);
    }
  }

  static async getPayslip(req, res) {
    try {
      let targetEmployeeId = req.params.employeeId || req.query.employeeId;
      if (!targetEmployeeId || targetEmployeeId === "me" || targetEmployeeId === "my") {
        targetEmployeeId = req.user?._id;
      }

      if (!targetEmployeeId || !mongoose.Types.ObjectId.isValid(targetEmployeeId)) {
        return sendBadRequestResponse(res, "Invalid employee ID");
      }

      const { cycle, month, year } = req.query;

      let run = null;
      let targetMonth;
      let targetYear;
      let monthIdx;
      let monthPrefix;
      let cycleName;

      if (cycle || month || year) {
        ({ targetMonth, targetYear, monthIdx, monthPrefix, cycleName } = normalizeCycleInput(cycle, month, year));
        run = await PayrollRunModel.findOne({
          cycle: cycleName,
          "payslips.employee": targetEmployeeId,
        }).sort({ department: 1, updatedAt: -1, createdAt: -1 });
      } else {
        run = await PayrollRunModel.findOne({
          "payslips.employee": targetEmployeeId,
        }).sort({ createdAt: -1 });

        if (run) {
          ({ targetMonth, targetYear, monthIdx, monthPrefix, cycleName } = normalizeCycleInput(
            run.cycle,
            run.month,
            run.year
          ));
        } else {
          ({ targetMonth, targetYear, monthIdx, monthPrefix, cycleName } = normalizeCycleInput(null, null, null));
        }
      }

      if (run) {
        const found = run.payslips.find((p) => String(p.employee) === String(targetEmployeeId));
        if (found) {
          return sendSuccessResponse(res, "Payslip fetched successfully", found);
        }
      }

      const settings = await getOrCreatePayrollSetting(req.user?._id);

      const employee = await UserModel.findById(targetEmployeeId)
        .select("-password -otp")
        .populate("department", "departmentName")
        .populate("designation", "designationName");

      if (!employee || employee.isUserDeleted) {
        return sendBadRequestResponse(res, "Employee not found");
      }

      if (!isEmployeeEligibleForCycle(employee, targetYear, monthIdx)) {
        const joinedStr = parseEmployeeJoiningDateStr(employee);
        return sendBadRequestResponse(
          res,
          `Payslip is not available for ${cycleName}. Employee joined on ${joinedStr || "a later date"}.`
        );
      }

      const totalWorkingDays = getCycleWorkingDays(targetYear, monthIdx, settings);
      const { daysWorked, unpaidLeaveDays } = await getEmployeePayableDays(
        employee._id,
        monthPrefix,
        totalWorkingDays
      );

      const monthlySalary = employee.salary && employee.salary > 0 ? employee.salary : 0;
      const computed = computeSalaryForEmployee(
        monthlySalary,
        settings,
        getStandardCalcOptions(settings, {
          daysWorked,
          totalWorkingDays,
          unpaidLeaveDays,
        })
      );

      return sendSuccessResponse(res, "Payslip fetched successfully", {
        employee: employee._id,
        employeeId: employee.employeeId,
        name: employee.name,
        avatarUrl: employee.avatarUrl,
        department: employee.department?.departmentName || "General",
        designation: employee.designation?.designationName || "Employee",
        cycle: cycleName,
        month: targetMonth,
        year: targetYear,
        days: `${daysWorked}/${totalWorkingDays}`,
        workingDays: totalWorkingDays,
        payableDays: daysWorked,
        annualCtc: computed.annualCtc,
        grossPay: computed.grossPay,
        earnings: {
          basicSalary: computed.earnings.basicSalary,
          hra: computed.earnings.hra,
          specialAllowance: computed.earnings.specialAllowance,
          otherAllowances: 0,
        },
        deductions: {
          providentFund: computed.deductions.providentFund,
          professionalTax: computed.deductions.professionalTax,
          employeeStateInsurance: computed.deductions.employeeStateInsurance,
          taxDeductedAtSource: computed.deductions.taxDeductedAtSource,
          leaveDeductions: computed.deductions.leaveDeductions,
          totalDeductions: computed.deductions.totalDeductions,
        },
        netPay: computed.netPay,
        status: "Ready",
        bankDetails: employee.salaryDetails
          ? {
            paymentMethod: employee.salaryDetails.paymentMethod || "Bank Transfer",
            bankName: employee.salaryDetails.bankName || "",
            accountNumber: employee.salaryDetails.accountNumber || "",
            ifscCode: employee.salaryDetails.ifscCode || "",
          }
          : {},
        payoutDate: computed.payoutDate,
      });
    } catch (error) {
      console.error("Get Payslip Error:", error);
      return sendErrorResponse(res, 500, "Failed to fetch payslip", error);
    }
  }

  static async getAllPayrollRuns(req, res) {
    try {
      const {
        page = 1,
        limit = 10,
        search = "",
        department,
        departmentId,
        cycle,
        month,
        year,
        status,
      } = req.query;

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, parseInt(limit, 10) || 10);
      const skip = (pageNum - 1) * limitNum;

      const andConditions = [];
      const payslipMatchConditions = [];

      const trimmedSearch = String(search || "").trim();
      let searchRegex = null;
      let matchedUserIdSet = new Set();

      if (trimmedSearch) {
        searchRegex = new RegExp(escapeRegex(trimmedSearch), "i");
        const matchedUsers = await UserModel.find({
          $or: [
            { name: searchRegex },
            { firstName: searchRegex },
            { lastName: searchRegex },
            { employeeId: searchRegex },
          ],
        })
          .select("_id")
          .lean();

        const matchedUserIds = matchedUsers.map((u) => u._id);
        matchedUserIdSet = new Set(matchedUserIds.map((id) => String(id)));

        payslipMatchConditions.push({
          $or: [
            { name: searchRegex },
            { employeeId: searchRegex },
            ...(matchedUserIds.length > 0
              ? [{ employee: { $in: matchedUserIds } }]
              : []),
          ],
        });
      }

      const deptParam = String(departmentId || department || "").trim();
      let targetDeptId = null;
      let targetDeptRegex = null;

      if (
        deptParam &&
        deptParam.toLowerCase() !== "all" &&
        deptParam.toLowerCase() !== "all departments"
      ) {
        if (mongoose.Types.ObjectId.isValid(deptParam)) {
          targetDeptId = new mongoose.Types.ObjectId(deptParam);
          const foundDept = await DepartmentModel.findOne({
            _id: targetDeptId,
            isDeleted: false,
          })
            .select("_id departmentName")
            .lean();
          if (foundDept?.departmentName) {
            targetDeptRegex = new RegExp(`^${escapeRegex(foundDept.departmentName)}$`, "i");
          }

          payslipMatchConditions.push({
            $or: [
              { departmentId: targetDeptId },
              ...(targetDeptRegex ? [{ department: targetDeptRegex }] : []),
            ],
          });
        } else {
          targetDeptRegex = new RegExp(`^${escapeRegex(deptParam)}$`, "i");
          const foundDept = await DepartmentModel.findOne({
            departmentName: targetDeptRegex,
            isDeleted: false,
          })
            .select("_id departmentName")
            .lean();

          if (foundDept) {
            targetDeptId = foundDept._id;
          }

          payslipMatchConditions.push({
            $or: [
              { department: targetDeptRegex },
              ...(targetDeptId ? [{ departmentId: targetDeptId }] : []),
            ],
          });
        }
      }

      if (payslipMatchConditions.length === 1) {
        if (trimmedSearch) {
          andConditions.push({ payslips: { $elemMatch: payslipMatchConditions[0] } });
        } else {
          andConditions.push({
            $or: [
              ...(targetDeptId ? [{ department: targetDeptId }] : []),
              ...(targetDeptRegex ? [{ departmentName: targetDeptRegex }] : []),
              { payslips: { $elemMatch: payslipMatchConditions[0] } },
            ],
          });
        }
      } else if (payslipMatchConditions.length > 1) {
        andConditions.push({
          payslips: { $elemMatch: { $and: payslipMatchConditions } },
        });
      }

      const cycleParam = String(cycle || "").trim();
      if (cycleParam && cycleParam.toLowerCase() !== "all") {
        andConditions.push({
          cycle: new RegExp(`^${escapeRegex(cycleParam)}$`, "i"),
        });
      } else {
        const monthParam = String(month || "").trim();
        if (monthParam && monthParam.toLowerCase() !== "all") {
          andConditions.push({
            month: new RegExp(`^${escapeRegex(monthParam)}$`, "i"),
          });
        }

        const yearParam = String(year || "").trim();
        if (yearParam && yearParam.toLowerCase() !== "all") {
          const parsedYear = parseInt(yearParam, 10);
          if (!isNaN(parsedYear)) {
            andConditions.push({ year: parsedYear });
          }
        }
      }

      const statusParam = String(status || "").trim();
      if (statusParam && statusParam.toLowerCase() !== "all") {
        andConditions.push({
          status: new RegExp(`^${escapeRegex(statusParam)}$`, "i"),
        });
      }

      const filter = andConditions.length > 0 ? { $and: andConditions } : {};

      const [rawRuns, total, dropdowns, allRunStats] = await Promise.all([
        PayrollRunModel.find(filter)
          .populate("executedBy", "name email")
          .populate("actionBy", "name email")
          .populate("payslips.employee", "name firstName lastName email employeeId avatarUrl phone")
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limitNum),
        PayrollRunModel.countDocuments(filter),
        getPayrollDropdownOptions(year),
        PayrollRunModel.aggregate([
          {
            $group: {
              _id: "$status",
              count: { $sum: 1 },
              netTotal: { $sum: "$netDisbursement" },
            },
          },
        ]),
      ]);

      let totalRunsCount = 0;
      let draftRuns = 0;
      let readyRuns = 0;
      let completedRuns = 0;
      let rejectedRuns = 0;
      let totalNetDisbursed = 0;

      allRunStats.forEach((item) => {
        totalRunsCount += item.count || 0;
        totalNetDisbursed += item.netTotal || 0;
        if (item._id === "Draft") draftRuns += item.count || 0;
        else if (item._id === "Ready") readyRuns += item.count || 0;
        else if (item._id === "Completed") completedRuns += item.count || 0;
        else if (item._id === "Rejected") rejectedRuns += item.count || 0;
      });

      const runs = rawRuns.map((runDoc) => {
        const runObj = runDoc.toObject();
        const allPayslips = Array.isArray(runObj.payslips) ? runObj.payslips : [];

        const filteredPayslips = allPayslips.filter((p) => {
          const empUser = p.employee && typeof p.employee === "object" ? p.employee : null;
          const empUserId = empUser ? String(empUser._id) : String(p.employee || "");

          if (searchRegex) {
            const matchesSearch =
              searchRegex.test(p.name || "") ||
              searchRegex.test(p.employeeId || "") ||
              (empUser &&
                (searchRegex.test(empUser.name || "") ||
                  searchRegex.test(empUser.employeeId || ""))) ||
              matchedUserIdSet.has(empUserId);
            if (!matchesSearch) return false;
          }

          if (targetDeptId || targetDeptRegex) {
            const matchesDept =
              (targetDeptId && p.departmentId && String(p.departmentId) === String(targetDeptId)) ||
              (targetDeptRegex && targetDeptRegex.test(p.department || ""));
            if (!matchesDept) return false;
          }

          return true;
        });

        const formattedEmployees = filteredPayslips.map((p) => {
          const empUser = p.employee && typeof p.employee === "object" ? p.employee : null;
          return {
            _id: p._id,
            employee: empUser?._id || p.employee,
            employeeId: p.employeeId || empUser?.employeeId || "",
            name: p.name || empUser?.name || "",
            email: empUser?.email || "",
            phone: empUser?.phone || null,
            avatarUrl: p.avatarUrl || empUser?.avatarUrl || null,
            department: p.department || "General",
            departmentId: p.departmentId || null,
            designation: p.designation || "Employee",
            grade: p.grade || "",
            days: p.days || "22/22",
            grossPay: p.grossPay || 0,
            deductions: p.deductions?.totalDeductions ?? 0,
            netPay: p.netPay || 0,
            status: p.status || "Ready",
            remarks: p.remarks || "",
            rejectionReason: p.rejectionReason || "",
            payoutDate: p.payoutDate || "",
          };
        });

        return {
          ...runObj,
          payslips: filteredPayslips,
          employees: formattedEmployees,
          matchedEmployeesCount: formattedEmployees.length,
        };
      });

      return sendSuccessResponse(res, "Payroll runs fetched successfully", {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
        summary: {
          totalRuns: totalRunsCount,
          draftRuns,
          readyRuns,
          completedRuns,
          rejectedRuns,
          totalNetDisbursed,
        },
        dropdowns,
        runs,
      });
    } catch (error) {
      console.error("Get All Payroll Runs Error:", error);
      return sendErrorResponse(res, 500, "Failed to fetch payroll runs", error);
    }
  }

  static async getPayrollRunById(req, res) {
    try {
      const { id } = req.params;
      const run = await PayrollRunModel.findById(id)
        .populate("executedBy", "name email")
        .populate("actionBy", "name email");
      if (!run) {
        return sendNotFoundResponse(res, "Payroll run not found");
      }
      return sendSuccessResponse(res, "Payroll run details fetched successfully", run);
    } catch (error) {
      console.error("Get Payroll Run By ID Error:", error);
      return sendErrorResponse(res, 500, "Failed to fetch payroll run details", error);
    }
  }

  static async actionPayrollRun(req, res) {
    try {
      const { id } = req.params;
      const { action, status, remarks, reason, rejectionReason, employeeId } = req.body;

      if (!id || !mongoose.Types.ObjectId.isValid(id)) {
        return sendBadRequestResponse(res, "Valid payroll run ID is required");
      }

      const rawAction = String(action || status || "").trim().toLowerCase();
      const acceptValues = ["accept", "accepted", "approve", "approved", "completed", "paid"];
      const rejectValues = ["reject", "rejected"];

      if (!acceptValues.includes(rawAction) && !rejectValues.includes(rawAction)) {
        return sendBadRequestResponse(
          res,
          "Invalid action. Please provide action as 'accept' or 'reject'."
        );
      }

      const isAccept = acceptValues.includes(rawAction);
      const adminRemarks = String(remarks || reason || rejectionReason || "").trim();

      const run = await PayrollRunModel.findById(id);
      if (!run) {
        return sendNotFoundResponse(res, "Payroll run not found");
      }

      if (employeeId) {
        const targetPayslip = run.payslips.find(
          (p) =>
            String(p.employee) === String(employeeId) ||
            String(p._id) === String(employeeId) ||
            (p.employeeId && String(p.employeeId).toLowerCase() === String(employeeId).trim().toLowerCase())
        );

        if (!targetPayslip) {
          return sendNotFoundResponse(res, "Employee payslip not found in this payroll run");
        }

        const prevPayslipStatus = targetPayslip.status;
        targetPayslip.status = isAccept ? "Paid" : "Rejected";
        targetPayslip.remarks = adminRemarks;
        if (!isAccept) {
          targetPayslip.rejectionReason = adminRemarks;
        }

        await run.save();

        await recordAuditLog(req, {
          action: `${isAccept ? "Accepted" : "Rejected"} Employee Payroll`,
          category: "Payroll",
          description: `${isAccept ? "Accepted" : "Rejected"} payroll for ${targetPayslip.name || "Employee"} (${run.cycle})`,
          targetResource: `${run.cycle} - ${targetPayslip.name || employeeId}`,
          diff: {
            before: prevPayslipStatus,
            after: targetPayslip.status,
          },
        });

        notifyUser(targetPayslip.employee, {
          title: `Payroll ${isAccept ? "Approved" : "Rejected"}`,
          message: isAccept
            ? `Your payroll for ${run.cycle} has been approved and marked as Paid. Net Pay: ₹${Number(targetPayslip.netPay || 0).toLocaleString("en-IN")}.`
            : `Your payroll for ${run.cycle} has been rejected by Admin.${adminRemarks ? ` Reason: ${adminRemarks}` : ""}`,
          category: "Payroll",
          type: isAccept ? "PAYROLL_APPROVED" : "PAYROLL_REJECTED",
          sender: req.user?._id,
          referenceId: run._id,
          referenceModel: "PayrollRun",
        }).catch(() => { });

        return sendSuccessResponse(
          res,
          `Employee payroll ${isAccept ? "accepted" : "rejected"} successfully`,
          {
            payrollRunId: run._id,
            cycle: run.cycle,
            payslip: targetPayslip,
          }
        );
      }

      const previousStatus = run.status;
      run.status = isAccept ? "Completed" : "Rejected";
      run.remarks = adminRemarks;
      run.rejectionReason = isAccept ? "" : adminRemarks;
      run.actionBy = req.user?._id || null;
      run.actionAt = new Date();

      if (isAccept) {
        run.executedBy = req.user?._id || run.executedBy;
        run.executedAt = new Date();
      }

      if (Array.isArray(run.payslips) && run.payslips.length > 0) {
        run.payslips.forEach((p) => {
          p.status = isAccept ? "Paid" : "Rejected";
          if (adminRemarks) {
            p.remarks = adminRemarks;
            if (!isAccept) p.rejectionReason = adminRemarks;
          }
        });
      }

      await run.save();

      await recordAuditLog(req, {
        action: `${isAccept ? "Accepted" : "Rejected"} Payroll Run`,
        category: "Payroll",
        description: `${isAccept ? "Accepted" : "Rejected"} payroll run for ${run.cycle} (${run.totalEmployees} employees)`,
        targetResource: run.cycle,
        diff: {
          before: previousStatus,
          after: run.status,
        },
      });

      if (Array.isArray(run.payslips)) {
        for (const p of run.payslips) {
          notifyUser(p.employee, {
            title: `Payroll ${isAccept ? "Approved" : "Rejected"}`,
            message: isAccept
              ? `Your payroll for ${run.cycle} has been approved. Net Pay: ₹${Number(p.netPay || 0).toLocaleString("en-IN")}.`
              : `Payroll run for ${run.cycle} was rejected by Admin.${adminRemarks ? ` Reason: ${adminRemarks}` : ""}`,
            category: "Payroll",
            type: isAccept ? "PAYROLL_APPROVED" : "PAYROLL_REJECTED",
            sender: req.user?._id,
            referenceId: run._id,
            referenceModel: "PayrollRun",
          }).catch(() => { });
        }
      }

      const updatedRun = await PayrollRunModel.findById(run._id)
        .select("-payslips")
        .populate("executedBy", "name email")
        .populate("actionBy", "name email");

      return sendSuccessResponse(
        res,
        `Payroll run for ${run.cycle} ${isAccept ? "accepted" : "rejected"} successfully`,
        updatedRun
      );
    } catch (error) {
      console.error("Action Payroll Run Error:", error);
      return sendErrorResponse(res, 500, "Failed to update payroll run status", error);
    }
  }
}
