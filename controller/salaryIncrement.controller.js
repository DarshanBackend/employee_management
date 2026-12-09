import mongoose from "mongoose";
import UserModel from "../model/user.model.js";
import DepartmentModel from "../model/department.model.js";
import "../model/designation.model.js";
import "../model/shift.model.js";
import "../model/role.model.js";
import PayrollSettingModel from "../model/payrollSetting.model.js";
import SalaryIncrementModel from "../model/salaryIncrement.model.js";
import { recordAuditLog } from "../utils/auditLogger.js";
import { notifyUser } from "../utils/notification.util.js";
import {
  sendSuccessResponse,
  sendErrorResponse,
  sendBadRequestResponse,
  sendNotFoundResponse,
} from "../utils/Response.utils.js";

const escapeRegex = (str = "") =>
  String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const normalizeIncrementDate = (rawDate) => {
  if (!rawDate || !String(rawDate).trim()) {
    return new Date().toISOString().split("T")[0];
  }
  const str = String(rawDate).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
    return str.slice(0, 10);
  }
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    return parsed.toISOString().split("T")[0];
  }
  return str;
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
      .populate("department", "departmentName icon color")
      .populate("designation", "designationName designationTitle level icon")
      .populate("shift", "shiftName startTime endTime durationHours workHoursDisplay breakTime teaBreaks color")
      .populate("customRole", "roleTitle category badgeColor permissions");
  }
  return UserModel.findOne({
    ...baseFilter,
    employeeId: new RegExp(`^${escapeRegex(trimmed)}$`, "i"),
  })
    .select("-password -otp")
    .populate("department", "departmentName icon color")
    .populate("designation", "designationName designationTitle level icon")
    .populate("shift", "shiftName startTime endTime durationHours workHoursDisplay breakTime teaBreaks color")
    .populate("customRole", "roleTitle category badgeColor permissions");
};

export const persistSalaryIncrementRecord = async ({
  employee,
  previousSalary,
  newSalary,
  incrementAmount,
  incrementDate,
  reason,
  req,
}) => {
  const oldSal = Number(previousSalary) || 0;
  const newSal = Number(newSalary) || 0;
  const incAmt =
    incrementAmount !== undefined && incrementAmount !== null && !isNaN(Number(incrementAmount))
      ? Number(incrementAmount)
      : Math.max(0, newSal - oldSal);

  const incPercent =
    oldSal > 0 ? Number(((incAmt / oldSal) * 100).toFixed(2)) : 0;
  const cleanDate = normalizeIncrementDate(incrementDate);
  const cleanReason =
    reason && String(reason).trim() ? String(reason).trim() : "Salary Increment";

  let deptId = null;
  let deptName = "General";
  if (employee.department && typeof employee.department === "object") {
    deptId = employee.department._id || null;
    deptName = employee.department.departmentName || "General";
  } else if (employee.department) {
    deptId = employee.department;
    const deptDoc = await DepartmentModel.findById(deptId).select("departmentName").lean();
    if (deptDoc?.departmentName) deptName = deptDoc.departmentName;
  }

  let desigName = employee.roleTitle || "Employee";
  if (employee.designation && typeof employee.designation === "object") {
    desigName =
      employee.designation.designationName ||
      employee.designation.designationTitle ||
      desigName;
  }

  const incrementDoc = await SalaryIncrementModel.create({
    employee: employee._id,
    employeeId: employee.employeeId || "",
    employeeName: employee.name || "",
    department: deptId,
    departmentName: deptName,
    designation: desigName,
    oldSalary: oldSal,
    incrementAmount: incAmt,
    newSalary: newSal,
    incrementPercentage: incPercent,
    incrementDate: cleanDate,
    reason: cleanReason,
    appliedBy: req?.user?._id || null,
  });

  employee.lastIncrement = {
    oldSalary: oldSal,
    incrementAmount: incAmt,
    newSalary: newSal,
    incrementPercentage: incPercent,
    incrementDate: cleanDate,
    reason: cleanReason,
    updatedAt: new Date(),
  };

  if (req) {
    await recordAuditLog(req, {
      action: "Applied Salary Increment",
      category: "Payroll",
      description: `Applied salary increment of ₹${incAmt.toLocaleString("en-IN")} for ${employee.name || employee.employeeId} (₹${oldSal.toLocaleString("en-IN")} → ₹${newSal.toLocaleString("en-IN")})`,
      targetResource: `${employee.name || "Employee"} (${employee.employeeId || employee._id})`,
      diff: {
        before: `₹${oldSal.toLocaleString("en-IN")}`,
        after: `₹${newSal.toLocaleString("en-IN")} (+₹${incAmt.toLocaleString("en-IN")})`,
      },
    }).catch(() => {});
  }

  notifyUser(employee._id, {
    title: "Salary Increment Applied",
    message: `Your monthly salary has been revised from ₹${oldSal.toLocaleString("en-IN")} to ₹${newSal.toLocaleString("en-IN")} (+₹${incAmt.toLocaleString("en-IN")}). Reason: ${cleanReason}.`,
    category: "Payroll",
    type: "SALARY_INCREMENT",
    sender: req?.user?._id || null,
    referenceId: incrementDoc._id,
    referenceModel: "SalaryIncrement",
  }).catch(() => {});

  return incrementDoc;
};

export class SalaryIncrementController {
  static async applySalaryIncrement(req, res) {
    try {
      const targetIdentifier =
        req.params?.id ||
        req.params?.employeeId ||
        req.body?.employeeId ||
        req.body?.employee ||
        req.body?.id;

      if (!targetIdentifier) {
        return sendBadRequestResponse(res, "Employee ID is required");
      }

      const employee = await resolveEmployeeByIdentifier(targetIdentifier);
      if (!employee) {
        return sendNotFoundResponse(res, "Employee not found");
      }

      const oldSalary = Number(employee.salary) || 0;
      const {
        incrementAmount,
        incrementPercentage,
        newSalary,
        incrementDate,
        reason,
      } = req.body;

      let resolvedIncrementAmount = 0;
      let resolvedNewSalary = oldSalary;

      if (incrementAmount !== undefined && incrementAmount !== null && String(incrementAmount).trim() !== "") {
        resolvedIncrementAmount = Number(incrementAmount);
        resolvedNewSalary = oldSalary + resolvedIncrementAmount;
      } else if (
        incrementPercentage !== undefined &&
        incrementPercentage !== null &&
        String(incrementPercentage).trim() !== ""
      ) {
        const pct = Number(incrementPercentage);
        if (isNaN(pct) || pct <= 0) {
          return sendBadRequestResponse(res, "Please provide a valid positive increment percentage");
        }
        resolvedIncrementAmount = Math.round((oldSalary * pct) / 100);
        resolvedNewSalary = oldSalary + resolvedIncrementAmount;
      } else if (newSalary !== undefined && newSalary !== null && String(newSalary).trim() !== "") {
        resolvedNewSalary = Number(newSalary);
        resolvedIncrementAmount = resolvedNewSalary - oldSalary;
      }

      if (
        isNaN(resolvedIncrementAmount) ||
        resolvedIncrementAmount <= 0 ||
        isNaN(resolvedNewSalary) ||
        resolvedNewSalary <= oldSalary
      ) {
        return sendBadRequestResponse(res, "Please provide a valid positive increment amount");
      }

      const settings = await PayrollSettingModel.findOne().lean();
      const basicPct = settings?.salaryComponents?.basicSalaryPercentage ?? 50;
      const hraPct = settings?.salaryComponents?.hraPercentage ?? 40;
      const newBasic = Math.round((resolvedNewSalary * basicPct) / 100);
      const newHra = Math.round((newBasic * hraPct) / 100);
      const newAllowances = Math.max(0, resolvedNewSalary - (newBasic + newHra));

      const currentDetails = employee.salaryDetails?.toObject ? employee.salaryDetails.toObject() : employee.salaryDetails || {};
      employee.salary = resolvedNewSalary;
      employee.salaryType = "Monthly";
      employee.salaryDetails = {
        ...currentDetails,
        currency: currentDetails.currency || "INR",
        basicSalary: newBasic,
        hra: newHra,
        allowances: newAllowances,
        paymentMethod: currentDetails.paymentMethod || "Bank Transfer",
      };

      const incrementDoc = await persistSalaryIncrementRecord({
        employee,
        previousSalary: oldSalary,
        newSalary: resolvedNewSalary,
        incrementAmount: resolvedIncrementAmount,
        incrementDate,
        reason,
        req,
      });

      await employee.save();

      const resultEmployee = employee.toObject();
      resultEmployee.departmentName = employee.department?.departmentName || "General";
      resultEmployee.roleTitle =
        employee.designation?.designationName ||
        employee.designation?.designationTitle ||
        employee.roleTitle ||
        "Team Member";

      return sendSuccessResponse(res, "Salary increment applied successfully", {
        increment: incrementDoc,
        employee: resultEmployee,
      });
    } catch (error) {
      console.error("Apply Salary Increment Error:", error);
      return sendErrorResponse(res, 500, "Failed to apply salary increment", error);
    }
  }

  static async getSalaryIncrements(req, res) {
    try {
      const {
        search = "",
        department = "",
        status = "",
        sortBy = "name",
        order = "asc",
        page = 1,
        limit = 10,
      } = req.query;

      const [employees, latestIncrementStats, departments] = await Promise.all([
        UserModel.find({
          role: "employee",
          isUserDeleted: { $ne: true },
        })
          .select("-password -otp")
          .populate("department", "departmentName")
          .populate("designation", "designationName designationTitle")
          .lean(),
        SalaryIncrementModel.aggregate([
          { $sort: { incrementDate: -1, createdAt: -1 } },
          {
            $group: {
              _id: "$employee",
              latest: { $first: "$$ROOT" },
              revisionCount: { $sum: 1 },
              totalIncrementSum: { $sum: "$incrementAmount" },
            },
          },
        ]),
        DepartmentModel.find({ isDeleted: false })
          .select("_id departmentName")
          .sort({ departmentName: 1 })
          .lean(),
      ]);

      const incrementMap = new Map();
      (latestIncrementStats || []).forEach((item) => {
        incrementMap.set(String(item._id), item);
      });

      let allRows = (employees || []).map((emp) => {
        const currentSalary = Number(emp.salary ?? emp.salaryDetails?.basicSalary ?? 0) || 0;
        const stat = incrementMap.get(String(emp._id));
        const dbLast = stat?.latest || (emp.lastIncrement?.incrementAmount > 0 ? emp.lastIncrement : null);
        const hasIncrement = Boolean(dbLast && Number(dbLast.incrementAmount) > 0);

        const oldSalary = hasIncrement ? Number(dbLast.oldSalary) || 0 : currentSalary;
        const incrementAmount = hasIncrement ? Number(dbLast.incrementAmount) || 0 : 0;
        const incrementPercentage = hasIncrement
          ? Number(dbLast.incrementPercentage) ||
            (oldSalary > 0 ? Number(((incrementAmount / oldSalary) * 100).toFixed(2)) : 0)
          : 0;
        const newSalary = currentSalary;
        const reason = hasIncrement ? dbLast.reason || "Salary Increment" : "Initial Salary";
        const lastIncrementDate = hasIncrement
          ? dbLast.incrementDate || null
          : emp.joiningDate || null;

        return {
          _id: emp._id,
          employeeId: emp.employeeId || "",
          name:
            emp.name ||
            `${emp.firstName || ""} ${emp.lastName || ""}`.trim() ||
            "Employee",
          avatarUrl: emp.avatarUrl || null,
          department: emp.department?.departmentName || "General",
          departmentId: emp.department?._id || null,
          designation:
            emp.designation?.designationName ||
            emp.designation?.designationTitle ||
            emp.roleTitle ||
            "Employee",
          oldSalary,
          incrementAmount,
          incrementPercentage,
          newSalary,
          reason,
          hasIncrement,
          lastIncrementDate,
          joiningDate: emp.joiningDate || null,
          revisionCount: stat?.revisionCount || (hasIncrement ? 1 : 0),
        };
      });

      const summary = {
        totalEmployees: allRows.length,
        incrementedCount: allRows.filter((r) => r.hasIncrement).length,
        noIncrementCount: allRows.filter((r) => !r.hasIncrement).length,
        totalIncrementAmount: allRows.reduce((sum, r) => sum + (r.incrementAmount || 0), 0),
      };

      const deptParam = String(department || "").trim();
      if (deptParam && deptParam.toLowerCase() !== "all") {
        if (mongoose.Types.ObjectId.isValid(deptParam)) {
          allRows = allRows.filter((r) => r.departmentId && String(r.departmentId) === deptParam);
        } else {
          const deptLower = deptParam.toLowerCase();
          allRows = allRows.filter((r) => (r.department || "").toLowerCase() === deptLower);
        }
      }

      const statusParam = String(status || "").trim().toLowerCase();
      if (statusParam === "incremented" || statusParam === "applied") {
        allRows = allRows.filter((r) => r.hasIncrement);
      } else if (statusParam === "none" || statusParam === "no_increment") {
        allRows = allRows.filter((r) => !r.hasIncrement);
      }

      const searchParam = String(search || "").trim().toLowerCase();
      if (searchParam) {
        allRows = allRows.filter(
          (r) =>
            (r.name || "").toLowerCase().includes(searchParam) ||
            (r.employeeId || "").toLowerCase().includes(searchParam) ||
            (r.department || "").toLowerCase().includes(searchParam) ||
            (r.reason || "").toLowerCase().includes(searchParam)
        );
      }

      const dir = String(order).toLowerCase() === "desc" ? -1 : 1;
      const sortKey = String(sortBy || "name").trim();
      allRows.sort((a, b) => {
        if (["oldSalary", "incrementAmount", "newSalary", "incrementPercentage"].includes(sortKey)) {
          return ((a[sortKey] || 0) - (b[sortKey] || 0)) * dir;
        }
        return (
          String(a[sortKey] || a.name || "").localeCompare(String(b[sortKey] || b.name || "")) *
          dir
        );
      });

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, parseInt(limit, 10) || 10);
      const total = allRows.length;
      const totalPages = Math.ceil(total / limitNum) || 1;
      const skip = (pageNum - 1) * limitNum;
      const increments = allRows.slice(skip, skip + limitNum);

      return sendSuccessResponse(res, "Salary increments fetched successfully", {
        summary,
        dropdowns: {
          departments: [
            { _id: "all", departmentName: "All Departments" },
            ...(departments || []),
          ],
        },
        total,
        page: pageNum,
        limit: limitNum,
        totalPages,
        increments,
      });
    } catch (error) {
      console.error("Get Salary Increments Error:", error);
      return sendErrorResponse(res, 500, "Failed to fetch salary increments", error);
    }
  }

  static async getEmployeeIncrementHistory(req, res) {
    try {
      const targetIdentifier =
        req.params?.employeeId || req.params?.id || req.query?.employeeId;
      if (!targetIdentifier) {
        return sendBadRequestResponse(res, "Employee ID is required");
      }

      const employee = await resolveEmployeeByIdentifier(targetIdentifier);
      if (!employee) {
        return sendNotFoundResponse(res, "Employee not found");
      }

      const history = await SalaryIncrementModel.find({ employee: employee._id })
        .populate("appliedBy", "name email")
        .sort({ incrementDate: -1, createdAt: -1 })
        .lean();

      return sendSuccessResponse(res, "Employee increment history fetched successfully", {
        employee: {
          _id: employee._id,
          employeeId: employee.employeeId,
          name: employee.name,
          avatarUrl: employee.avatarUrl,
          department: employee.department?.departmentName || "General",
          designation: employee.designation?.designationName || employee.roleTitle || "Employee",
          currentSalary: employee.salary || 0,
          joiningDate: employee.joiningDate || null,
        },
        totalRevisions: history.length,
        history,
      });
    } catch (error) {
      console.error("Get Employee Increment History Error:", error);
      return sendErrorResponse(res, 500, "Failed to fetch employee increment history", error);
    }
  }
}
