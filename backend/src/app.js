
import "dotenv/config";
import express from "express";
import cors from "cors";

import authRoutes from "./routes/authRoutes.js";
import userRoutes from "./routes/userRoutes.js";
import inwardRoutes from "./routes/inwardRoutes.js";
import outwardRoutes from "./routes/outwardRoutes.js";
import uploadRoutes from "./routes/uploadRoutes.js";
import documentRoutes from "./routes/documentRoutes.js";
import { openFileLink } from "./controllers/fileLinkController.js";
import warehouseRoutes from "./routes/warehouseRoutes.js";
import companyRoutes from "./routes/companyRoutes.js";
import reportRoutes from "./routes/reportRoutes.js";
import productRoutes from "./routes/productRoutes.js";
import transferRoutes from "./routes/transferRoutes.js";

const app = express();

// Gzip compression
try {
  const { default: compression } = await import("compression");
  app.use(compression());
} catch {
  console.warn(
    "[perf] 'compression' is not installed - run npm install compression"
  );
}

const allowedOrigins = [
  "http://localhost:5173",
  process.env.FRONTEND_URL,
].filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests without an Origin header
      if (!origin) {
        return callback(null, true);
      }

      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
    maxAge: 86400,
  })
);

app.use(express.json());

app.get("/", (req, res) => {
  res.json({ message: "Warehouse backend is running" });
});

app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/grn", inwardRoutes);
app.use("/api/outward", outwardRoutes);
app.use("/api/upload", uploadRoutes);
// Permanent file links (Excel export). Public on purpose: the signed token in the link is the permission.
app.get("/api/files/open", openFileLink);
app.use("/api/documents", documentRoutes);
app.use("/api/warehouses", warehouseRoutes);
app.use("/api/companies", companyRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/products", productRoutes);
app.use("/api/transfers", transferRoutes);

// 404 fallback
app.use((req, res) => {
  res.status(404).json({ message: "Route not found" });
});

// Central error handler
app.use((err, req, res, next) => {
  console.error(err);

  res.status(err.status || 500).json({
    message: err.message || "Internal server error",
  });
});

export default app;

