import mongoose from "mongoose";

const SalaryIncrementSchema = new mongoose.Schema(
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
    oldSalary: {
      type: Number,
      required: true,
      min: [0, "Old salary cannot be negative"],
    },
    incrementAmount: {
      type: Number,
      required: true,
      min: [0, "Increment amount cannot be negative"],
    },
    newSalary: {
      type: Number,
      required: true,
      min: [0, "New salary cannot be negative"],
    },
    incrementPercentage: {
      type: Number,
      default: 0,
    },
    incrementDate: {
      type: String,
      default: () => new Date().toISOString().split("T")[0],
      trim: true,
    },
    reason: {
      type: String,
      default: "Salary Increment",
      trim: true,
    },
    appliedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

SalaryIncrementSchema.index({ employee: 1, incrementDate: -1, createdAt: -1 });

const SalaryIncrementModel = mongoose.model("SalaryIncrement", SalaryIncrementSchema);
export default SalaryIncrementModel;
