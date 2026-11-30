
import mongoose from "mongoose";

mongoose.set("autoIndex", false);

mongoose.connection.on("connected", () => {
    console.log("MongoDB Connected Successfully");
});

mongoose.connection.on("disconnected", () => {
    console.log("MongoDB Disconnected");
});

mongoose.connection.on("reconnected", () => {
    console.log("MongoDB Reconnected");
});

mongoose.connection.on("error", (error) => {
    console.error("MongoDB Error:", error);
});

export async function connectDB(DB_URL) {
    try {
        await mongoose.connect(DB_URL, {
            autoIndex: false,
            serverSelectionTimeoutMS: 15000,
            connectTimeoutMS: 15000,
            socketTimeoutMS: 45000,
            maxPoolSize: 10,
            minPoolSize: 1,
            maxIdleTimeMS: 30000,
            heartbeatFrequencyMS: 10000,
            retryWrites: true,
            retryReads: true,
        });

        console.log(
            "MongoDB Connected:",
            mongoose.connection.host
        );

    } catch (error) {
        console.error("MongoDB Initial Connection Failed:", error);
        throw error;
    }
}