import express from "express";
import { AuthController } from "../controller/auth.controller.js";
import { EmployeeController } from "../controller/employee.controller.js";
import { DepartmentController } from "../controller/department.controller.js";
import { DesignationController } from "../controller/designation.controller.js";
import { LeaveTypeController } from "../controller/leaveType.controller.js";
import { LeavePolicyController } from "../controller/leavePolicy.controller.js";
import { LeaveController } from "../controller/leave.controller.js";
import { HolidayController } from "../controller/holiday.controller.js";
import { AttendanceRuleController } from "../controller/attendanceRule.controller.js";
import { PayrollController } from "../controller/payroll.controller.js";
import { SalaryIncrementController } from "../controller/salaryIncrement.controller.js";
import { ExportReportController } from "../controller/exportReport.controller.js";
import { ReportsAnalyticsController } from "../controller/reportsAnalytics.controller.js";
import { RoleController } from "../controller/role.controller.js";
import { AuditLogController } from "../controller/auditLog.controller.js";
import { DocumentController } from "../controller/document.controller.js";
import { DocumentTemplateController } from "../controller/documentTemplate.controller.js";
import { ShiftController } from "../controller/shift.controller.js";
import { AttendanceController } from "../controller/attendance.controller.js";
import { WorkLogController } from "../controller/workLog.controller.js";
import { PendingActionController } from "../controller/pendingAction.controller.js";
import { HomeController } from "../controller/home.controller.js";
import { ProfileUpdateRequestController } from "../controller/profileUpdateRequest.controller.js";
import { RequestHubController } from "../controller/requestHub.controller.js";
import { AnnouncementController } from "../controller/announcement.controller.js";
import { NotificationController } from "../controller/notification.controller.js";
import {
  getProfile,
  updateProfile,
  getSettings,
  updateSettings,
  deleteAccount,
} from "../controller/user.controller.js";
import { UserAuth, adminAuth, employeeAuth, optionalUserAuth } from "../middleware/auth.middleware.js";
import { upload, listBucketObjects, deleteManyFromS3 } from "../middleware/imageupload.js";
import {
  sendResponse,
  sendSuccessResponse,
  sendErrorResponse,
  sendBadRequestResponse,
} from "../utils/Response.utils.js";

const indexRouter = express.Router();

const employeeUploadFields = upload.fields([
  { name: "profilePhoto", maxCount: 1 },
  { name: "panCard", maxCount: 1 },
  { name: "aadhaarCard", maxCount: 1 },
  { name: "addressProof", maxCount: 1 },
  { name: "educationCertificate", maxCount: 1 },
  { name: "experienceLetter", maxCount: 1 },
  { name: "joiningLetter", maxCount: 1 },
]);

indexRouter.post("/auth/send-register-otp", AuthController.sendRegisterOtp);
indexRouter.post("/auth/verify-register-otp", AuthController.verifyRegisterOtp);
indexRouter.post("/auth/create-password", AuthController.createPassword);

indexRouter.post("/auth/login", AuthController.login);

indexRouter.post("/auth/forgot-password", AuthController.sendForgotMailOtp);
indexRouter.post("/auth/verify-otp", AuthController.verifyForgetOtp);
indexRouter.post("/auth/reset-password", AuthController.resetPassword);

indexRouter.get("/getHomeDashboard", UserAuth, HomeController.getHomeDashboard);

indexRouter.post("/addEmployee", UserAuth, adminAuth, employeeUploadFields, EmployeeController.addEmployee);
indexRouter.get("/getAllEmployees", UserAuth, adminAuth, EmployeeController.getAllEmployees);
indexRouter.get("/admin/employees/export", UserAuth, adminAuth, EmployeeController.exportEmployees);
indexRouter.get("/employees/export", UserAuth, adminAuth, EmployeeController.exportEmployees);
indexRouter.get("/getEmployeeById/:id", UserAuth, EmployeeController.getEmployeeById);
indexRouter.patch("/updateEmployee/:id", UserAuth, adminAuth, employeeUploadFields, EmployeeController.updateEmployee);
indexRouter.patch("/updateStatus/:id", UserAuth, adminAuth, EmployeeController.updateStatus);
indexRouter.delete("/deleteEmployee/:id", UserAuth, adminAuth, EmployeeController.deleteEmployee);

indexRouter.post("/addDepartment", UserAuth, adminAuth, upload.single("icon"), DepartmentController.addDepartment);
indexRouter.get("/getAllDepartments", UserAuth, DepartmentController.getAllDepartments);
indexRouter.get("/getDepartmentById/:id", UserAuth, DepartmentController.getDepartmentById);
indexRouter.patch("/updateDepartment/:id", UserAuth, adminAuth, upload.single("icon"), DepartmentController.updateDepartment);
indexRouter.delete("/deleteDepartment/:id", UserAuth, adminAuth, DepartmentController.deleteDepartment);
indexRouter.get("/getDepartmentHeadsList", UserAuth, adminAuth, DepartmentController.getDepartmentHeadsList);

indexRouter.post("/addDesignation", UserAuth, adminAuth, upload.single("icon"), DesignationController.addDesignation);
indexRouter.get("/getAllDesignations", UserAuth, DesignationController.getAllDesignations);
indexRouter.get("/getDesignationById/:id", UserAuth, DesignationController.getDesignationById);
indexRouter.patch("/updateDesignation/:id", UserAuth, adminAuth, upload.single("icon"), DesignationController.updateDesignation);
indexRouter.delete("/deleteDesignation/:id", UserAuth, adminAuth, DesignationController.deleteDesignation);
indexRouter.get("/getDesignationLevels", DesignationController.getDesignationLevels);

indexRouter.post("/addLeaveType", UserAuth, adminAuth, upload.single("icon"), LeaveTypeController.addLeaveType);
indexRouter.get("/getAllLeaveTypes", UserAuth, LeaveTypeController.getAllLeaveTypes);
indexRouter.get("/getLeaveTypeById/:id", UserAuth, LeaveTypeController.getLeaveTypeById);
indexRouter.patch("/updateLeaveType/:id", UserAuth, adminAuth, upload.single("icon"), LeaveTypeController.updateLeaveType);
indexRouter.delete("/deleteLeaveType/:id", UserAuth, adminAuth, LeaveTypeController.deleteLeaveType);
indexRouter.get("/getLeaveTypeDropdown", UserAuth, LeaveTypeController.getLeaveTypeDropdown);
indexRouter.post("/seedDefaultLeaveTypes", UserAuth, adminAuth, LeaveTypeController.seedDefaultLeaveTypes);

indexRouter.post("/addLeavePolicy", UserAuth, adminAuth, LeavePolicyController.addLeavePolicy);
indexRouter.get("/getAllLeavePolicies", UserAuth, LeavePolicyController.getAllLeavePolicies);
indexRouter.get("/getLeavePolicyById/:id", UserAuth, LeavePolicyController.getLeavePolicyById);
indexRouter.patch("/updateLeavePolicy/:id", UserAuth, adminAuth, LeavePolicyController.updateLeavePolicy);
indexRouter.delete("/deleteLeavePolicy/:id", UserAuth, adminAuth, LeavePolicyController.deleteLeavePolicy);

indexRouter.post("/applyLeave", UserAuth, LeaveController.applyLeave);
indexRouter.get("/getMyLeaves", UserAuth, LeaveController.getMyLeaves);
indexRouter.get("/getLeaveBalances", UserAuth, LeaveController.getMyLeaveBalances);
indexRouter.delete("/cancelLeave/:id", UserAuth, LeaveController.cancelLeave);
indexRouter.get("/getLeaveById/:id", UserAuth, LeaveController.getLeaveById);

indexRouter.get("/getAllLeaves", UserAuth, adminAuth, LeaveController.getAllLeaves);
indexRouter.patch("/actionLeave/:id", UserAuth, adminAuth, LeaveController.actionLeave);
indexRouter.patch("/action/leaves/:id", UserAuth, adminAuth, LeaveController.actionLeave);

indexRouter.post("/addHoliday", UserAuth, adminAuth, HolidayController.addHoliday);
indexRouter.get("/getAllHolidays", UserAuth, HolidayController.getAllHolidays);
indexRouter.get("/getHolidayById/:id", UserAuth, HolidayController.getHolidayById);
indexRouter.patch("/updateHoliday/:id", UserAuth, adminAuth, HolidayController.updateHoliday);
indexRouter.delete("/deleteHoliday/:id", UserAuth, adminAuth, HolidayController.deleteHoliday);
indexRouter.get("/getHolidayCalendar", UserAuth, HolidayController.getCalendarHolidays);

indexRouter.get("/getAttendanceRules", UserAuth, AttendanceRuleController.getAttendanceRules);
indexRouter.patch("/updateAttendanceRules", UserAuth, adminAuth, AttendanceRuleController.updateAllAttendanceRules);
indexRouter.patch("/updateOvertimeRules", UserAuth, adminAuth, AttendanceRuleController.updateOvertimeRules);
indexRouter.patch("/updateAutoAttendance", UserAuth, adminAuth, AttendanceRuleController.updateAutoAttendance);
indexRouter.patch("/updateGeofencing", UserAuth, adminAuth, AttendanceRuleController.updateGeofencing);
indexRouter.patch("/updateIpRestriction", UserAuth, adminAuth, AttendanceRuleController.updateIpRestriction);

indexRouter.post("/attendance/checkIn", UserAuth, AttendanceController.checkIn);
indexRouter.post("/attendance/checkOut", UserAuth, AttendanceController.checkOut);
indexRouter.get("/attendance/todayStatus", UserAuth, AttendanceController.getTodayAttendanceStatus);
indexRouter.get("/attendance/getMonthlyHistory", UserAuth, AttendanceController.getMonthlyHistory);
indexRouter.post("/attendance/resumeTracker", UserAuth, AttendanceController.startTracker);
indexRouter.post("/attendance/pauseTracker", UserAuth, AttendanceController.pauseTracker);
indexRouter.get("/attendance/breakSummary", UserAuth, AttendanceController.getBreakSummary);

indexRouter.post("/attendance/applyRegularization", UserAuth, AttendanceController.applyRegularization);
indexRouter.get("/attendance/myRegularizations", UserAuth, AttendanceController.getMyRegularizations);
indexRouter.get("/attendance/regularizationInbox", UserAuth, adminAuth, AttendanceController.getRegularizationInbox);
indexRouter.patch("/attendance/actionRegularization/:id", UserAuth, adminAuth, AttendanceController.actionRegularization);

indexRouter.get("/attendance/admin/daily-report", UserAuth, adminAuth, AttendanceController.getAdminDailyReport);
indexRouter.get("/attendance/admin/daily-report/:date", UserAuth, adminAuth, AttendanceController.getAdminDailyReport);
indexRouter.get("/attendance/admin/history", UserAuth, adminAuth, AttendanceController.getAdminHistory);
indexRouter.get("/attendance/admin/summary", UserAuth, adminAuth, AttendanceController.getAdminSummary);
indexRouter.patch("/attendance/admin/:id/status", UserAuth, adminAuth, AttendanceController.updateAttendanceStatusByAdmin);

indexRouter.post("/addDailyWork", UserAuth, WorkLogController.submitMyWork);
indexRouter.patch("/editDailyWork/:id", UserAuth, WorkLogController.updateMyWork);
indexRouter.get("/getMyDailyWork", UserAuth, WorkLogController.getMyWork);
indexRouter.get("/getTodayWorkStatus", UserAuth, WorkLogController.getTodayWorkStatus);
indexRouter.get("/admin/getAllDailyWork", UserAuth, adminAuth, WorkLogController.getAllWorkAdmin);
indexRouter.post("/admin/addEmployeeWork", UserAuth, adminAuth, WorkLogController.adminAddWork);
indexRouter.patch("/admin/editEmployeeWork/:id", UserAuth, adminAuth, WorkLogController.adminEditWork);
indexRouter.delete("/admin/deleteEmployeeWork/:id", UserAuth, adminAuth, WorkLogController.adminDeleteWork);
indexRouter.post("/admin/triggerWorkWindow", UserAuth, adminAuth, WorkLogController.adminTriggerWorkWindowForTest);

indexRouter.get("/pendingActions", UserAuth, adminAuth, PendingActionController.getPendingActions);
indexRouter.patch("/pendingActions/action/:type/:id", UserAuth, adminAuth, PendingActionController.actionPendingRequest);
indexRouter.post("/pendingActions/approveAll", UserAuth, adminAuth, PendingActionController.approveAllPendingActions);

indexRouter.post("/addShift", UserAuth, adminAuth, ShiftController.addShift);
indexRouter.get("/getAllShifts", UserAuth, ShiftController.getAllShifts);
indexRouter.get("/getShiftById/:id", UserAuth, ShiftController.getShiftById);
indexRouter.patch("/updateShift/:id", UserAuth, adminAuth, ShiftController.updateShift);
indexRouter.delete("/deleteShift/:id", UserAuth, adminAuth, ShiftController.deleteShift);
indexRouter.get("/getShiftDropdown", UserAuth, ShiftController.getShiftDropdown);

indexRouter.get("/getWeeklyRoster", UserAuth, ShiftController.getWeeklyRoster);
indexRouter.post("/assignWeeklyRoster", UserAuth, adminAuth, ShiftController.assignWeeklyRoster);
indexRouter.post("/assignEmployeeShift", UserAuth, adminAuth, ShiftController.assignEmployeeShift);

indexRouter.get("/getPayrollSettings", UserAuth, PayrollController.getPayrollSettings);
indexRouter.patch("/updatePayrollSettings", UserAuth, adminAuth, PayrollController.updatePayrollSettings);
indexRouter.post("/calculateSalaryBreakdown", UserAuth, PayrollController.calculateSalaryBreakdown);

indexRouter.get("/payroll/salaryStructures", UserAuth, PayrollController.getSalaryStructures);
indexRouter.post("/payroll/generatePayslip", UserAuth, adminAuth, PayrollController.generatePayslip);
indexRouter.get("/payroll/getPayslip", UserAuth, PayrollController.getPayslip);
indexRouter.get("/payroll/getPayslip/:employeeId", UserAuth, PayrollController.getPayslip);

indexRouter.get("/payroll/preRunCalculations", UserAuth, adminAuth, PayrollController.getPreRunCalculations);
indexRouter.get("/payroll/getSalarySetup", UserAuth, adminAuth, PayrollController.getSalarySetup);
indexRouter.post("/payroll/applyIncrement", UserAuth, adminAuth, SalaryIncrementController.applySalaryIncrement);
indexRouter.get("/payroll/getSalaryIncrements", UserAuth, adminAuth, SalaryIncrementController.getSalaryIncrements);
indexRouter.get("/getSalaryIncrements", UserAuth, adminAuth, SalaryIncrementController.getSalaryIncrements);
indexRouter.get("/payroll/getEmployeeIncrementHistory/:employeeId", UserAuth, SalaryIncrementController.getEmployeeIncrementHistory);
indexRouter.post("/payroll/executeMonthlyPayroll", UserAuth, adminAuth, PayrollController.executeMonthlyPayroll);
indexRouter.get("/payroll/getAllPayrollRuns", UserAuth, adminAuth, PayrollController.getAllPayrollRuns);
indexRouter.get("/payroll/getPayrollRunById/:id", UserAuth, adminAuth, PayrollController.getPayrollRunById);
indexRouter.patch("/payroll/actionPayrollRun/:id", UserAuth, adminAuth, PayrollController.actionPayrollRun);

indexRouter.get("/getExportFormOptions", UserAuth, ExportReportController.getExportFormOptions);
indexRouter.get("/getRecentExports", UserAuth, ExportReportController.getRecentExports);
indexRouter.post("/generateExport", UserAuth, ExportReportController.generateExport);
indexRouter.get("/generateExport", UserAuth, ExportReportController.generateExport);
indexRouter.get("/downloadRecentExport/:id", optionalUserAuth, ExportReportController.downloadRecentExport);
indexRouter.delete("/deleteExport/:id", UserAuth, adminAuth, ExportReportController.deleteExport);

indexRouter.get("/getReportsAnalytics", UserAuth, ReportsAnalyticsController.getReportsAnalytics);
indexRouter.post("/exportAnalyticsPdf", UserAuth, ReportsAnalyticsController.exportAnalyticsPdf);
indexRouter.get("/exportAnalyticsPdf", UserAuth, ReportsAnalyticsController.exportAnalyticsPdf);

indexRouter.get("/getAllRoles", UserAuth, RoleController.getAllRoles);
indexRouter.get("/getRoleById/:id", UserAuth, RoleController.getRoleById);
indexRouter.post("/addRole", UserAuth, adminAuth, RoleController.addRole);
indexRouter.patch("/updateRole/:id", UserAuth, adminAuth, RoleController.updateRole);
indexRouter.patch("/updateRolePermissions/:id", UserAuth, adminAuth, RoleController.updateRolePermissions);
indexRouter.patch("/toggleRoleStatus/:id", UserAuth, adminAuth, RoleController.toggleRoleStatus);
indexRouter.delete("/deleteRole/:id", UserAuth, adminAuth, RoleController.deleteRole);
indexRouter.get("/getAvailablePermissions", UserAuth, RoleController.getAvailablePermissions);
indexRouter.post("/assignRoleToUser", UserAuth, adminAuth, RoleController.assignRoleToUser);
indexRouter.get("/getRoleAssignedUsers/:id", UserAuth, RoleController.getRoleAssignedUsers);
indexRouter.get("/getMyPermissions", UserAuth, RoleController.getMyPermissions);
indexRouter.get("/getUsersAndRoles", UserAuth, adminAuth, RoleController.getUsersAndRoles);
indexRouter.get("/getUsersWithRoles", UserAuth, adminAuth, RoleController.getUsersAndRoles);
indexRouter.patch("/updateUserPermissions/:id", UserAuth, adminAuth, RoleController.updateUserPermissions);
indexRouter.patch("/toggleUserStatus/:id", UserAuth, adminAuth, RoleController.toggleUserStatus);

indexRouter.get("/getAuditLogs", UserAuth, AuditLogController.getAuditLogs);
indexRouter.get("/getAuditLogById/:id", UserAuth, AuditLogController.getAuditLogById);
indexRouter.get("/getAuditLogDiff/:id", UserAuth, AuditLogController.getAuditLogDiff);
indexRouter.post("/createAuditLog", UserAuth, adminAuth, AuditLogController.createAuditLog);
indexRouter.get("/exportAuditLogs", UserAuth, adminAuth, AuditLogController.exportAuditLogs);

indexRouter.get("/getAllDocuments", UserAuth, DocumentController.getAllDocuments);
indexRouter.get("/getMyDocuments", UserAuth, DocumentController.getMyDocuments);
indexRouter.get("/getDocumentById/:id", UserAuth, DocumentController.getDocumentById);
indexRouter.get("/getDocumentFormOptions", UserAuth, DocumentController.getDocumentFormOptions);
indexRouter.post("/uploadDocument", UserAuth, upload.single("file"), DocumentController.uploadDocument);
indexRouter.get("/previewDocument/:id", UserAuth, DocumentController.previewDocument);
indexRouter.get("/downloadDocument/:id", UserAuth, DocumentController.downloadDocument);
indexRouter.patch("/updateDocumentStatus/:id", UserAuth, adminAuth, DocumentController.updateDocumentStatus);
indexRouter.delete("/deleteDocument/:id", UserAuth, DocumentController.deleteDocument);

indexRouter.get("/getDocumentTemplatePresets", UserAuth, DocumentTemplateController.getPresets);
indexRouter.get("/getDocumentTemplateVariables", UserAuth, DocumentTemplateController.getSmartVariables);
indexRouter.get("/getAllDocumentTemplates", UserAuth, DocumentTemplateController.getAllTemplates);
indexRouter.get("/getDocumentTemplateById/:id", UserAuth, DocumentTemplateController.getTemplateById);
indexRouter.post("/createDocumentTemplate", UserAuth, adminAuth, upload.single("attachment"), DocumentTemplateController.createTemplate);
indexRouter.patch("/updateDocumentTemplate/:id", UserAuth, adminAuth, upload.single("attachment"), DocumentTemplateController.updateTemplate);
indexRouter.delete("/deleteDocumentTemplate/:id", UserAuth, adminAuth, DocumentTemplateController.deleteTemplate);
indexRouter.post("/previewDocumentTemplate/:id", UserAuth, DocumentTemplateController.previewTemplate);
indexRouter.post("/generateDocumentTemplate/:id", UserAuth, DocumentTemplateController.generateDocument);

indexRouter.post("/auth/change-password", UserAuth, AuthController.changePassword);

indexRouter.get("/auth/me", UserAuth, AuthController.getUser);
indexRouter.post("/auth/logout", UserAuth, AuthController.logout);
indexRouter.patch("/auth/update-fcm-token", UserAuth, AuthController.updateFcmToken);
indexRouter.post("/notifications/test-push", NotificationController.testPushNotification);

indexRouter.patch("/user/updateProfile", UserAuth, upload.single("avatar"), updateProfile);
indexRouter.get("/user/getProfile", UserAuth, getProfile);
indexRouter.patch("/user/updateContactInfo", UserAuth, ProfileUpdateRequestController.saveContactChanges);
indexRouter.post("/user/requestOfficialInfoUpdate", UserAuth, ProfileUpdateRequestController.submitRequest);
indexRouter.get("/user/myProfileUpdateRequests", UserAuth, ProfileUpdateRequestController.getMyRequests);
indexRouter.get("/admin/profileUpdateRequests", UserAuth, adminAuth, ProfileUpdateRequestController.getAllRequests);
indexRouter.delete("/deleteProfileUpdateRequest/:id", UserAuth, ProfileUpdateRequestController.deleteRequest);
indexRouter.patch("/admin/profileUpdateRequest/:id", UserAuth, adminAuth, ProfileUpdateRequestController.actionRequest);

indexRouter.get("/user/myRequestsHub", UserAuth, RequestHubController.getMyRequestsHub);
indexRouter.post("/user/submitExpenseRequest", UserAuth, RequestHubController.submitExpenseRequest);
indexRouter.delete("/user/cancelRequest/:category/:id", UserAuth, RequestHubController.cancelRequest);

indexRouter.post("/createAnnouncement", UserAuth, adminAuth, AnnouncementController.createAnnouncement);
indexRouter.get("/getCompanyAnnouncements", UserAuth, AnnouncementController.getCompanyAnnouncements);
indexRouter.get("/admin/announcements", UserAuth, adminAuth, AnnouncementController.getAllAnnouncements);
indexRouter.get("/getRecipientOptions", UserAuth, AnnouncementController.getRecipientOptions);
indexRouter.get("/getAnnouncementById/:id", UserAuth, AnnouncementController.getAnnouncementById);
indexRouter.patch("/updateAnnouncement/:id", UserAuth, adminAuth, AnnouncementController.updateAnnouncement);
indexRouter.delete("/deleteAnnouncement/:id", UserAuth, adminAuth, AnnouncementController.deleteAnnouncement);

indexRouter.get("/getNotifications", UserAuth, NotificationController.getNotifications);
indexRouter.get("/getNotificationCounts", UserAuth, NotificationController.getNotificationCounts);
indexRouter.patch("/markAllAsRead", UserAuth, NotificationController.markAllAsRead);
indexRouter.patch("/markAsRead/:id", UserAuth, NotificationController.markAsRead);
indexRouter.delete("/clearAllNotification", UserAuth, NotificationController.clearAllNotification);
indexRouter.delete("/deleteNotification/:id", UserAuth, NotificationController.deleteNotification);

indexRouter.patch("/user/updateSettings", UserAuth, updateSettings);
indexRouter.get("/user/getSettings", UserAuth, getSettings);

indexRouter.delete("/user/deleteAccount", UserAuth, deleteAccount);

indexRouter.get("/list", EmployeeController.getAllUploadedImages);
indexRouter.get("/employee/allImages", EmployeeController.getAllUploadedImages);
indexRouter.get("/employee/images", EmployeeController.getAllUploadedImages);

indexRouter.delete("/deleteMany", async (req, res) => {
  try {
    const { images } = req.body;
    if (!Array.isArray(images) || !images.length) return sendBadRequestResponse(res, "URLs array required");

    const keys = images
      .map((url) => {
        if (String(url).includes(".amazonaws.com/")) {
          return String(url).split(".amazonaws.com/")[1];
        } else if (String(url).includes("/uploads/")) {
          return String(url).split("/uploads/")[1];
        } else {
          return String(url).substring(String(url).lastIndexOf("/") + 1);
        }
      })
      .filter(Boolean);

    if (!keys.length) return sendBadRequestResponse(res, "Invalid URLs");

    await deleteManyFromS3(keys);

    return sendSuccessResponse(res, "Deleted multiple files", {
      deleted: keys.length,
      keys,
    });
  } catch (error) {
    return sendErrorResponse(res, 500, "Delete many error", error);
  }
});

export default indexRouter;