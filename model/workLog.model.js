import mongoose from "mongoose";

const WorkLogSchema = new mongoose.Schema(
  {
    employee: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    employeeId: {
      type: String,
      default: "",
      trim: true,
    },
    employeeName: {
      type: String,
      default: "",
      trim: true,
    },
    department: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Department",
      default: null,
      index: true,
    },
    departmentName: {
      type: String,
      default: "General",
      trim: true,
    },
    designation: {
      type: String,
      default: "Employee",
      trim: true,
    },
    attendance: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Attendance",
      default: null,
    },
    date: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    formattedDate: {
      type: String,
      default: "",
      trim: true,
    },
    description: {
      type: String,
      default: "",
      trim: true,
    },
    projectName: {
      type: String,
      default: "",
      trim: true,
    },
    triggerType: {
      type: String,
      enum: ["SHIFT_COMPLETED", "TRACKER_STOPPED", "LEAVE", "ADMIN_ENTRY", "MANUAL"],
      default: "SHIFT_COMPLETED",
    },
    windowAnchorAt: {
      type: Date,
      default: null,
    },
    editExpiresAt: {
      type: Date,
      default: null,
    },
    submittedAt: {
      type: Date,
      default: Date.now,
    },
    lastEditedAt: {
      type: Date,
      default: null,
    },
    addedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    addedByRole: {
      type: String,
      enum: ["employee", "admin"],
      default: "employee",
    },
    lastEditedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    lastEditedByRole: {
      type: String,
      enum: ["employee", "admin", null],
      default: null,
    },
    status: {
      type: String,
      enum: ["Submitted", "Updated", "Admin Added", "Admin Updated"],
      default: "Submitted",
    },
    isDeleted: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true }
);

WorkLogSchema.index({ employee: 1, date: 1 }, { unique: true });
WorkLogSchema.index({ date: -1, department: 1 });

const WorkLogModel = mongoose.model("WorkLog", WorkLogSchema);
export default WorkLogModel;
