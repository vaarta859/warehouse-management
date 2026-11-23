import multer from "multer";
import { compressUploads } from "../utils/compressFile.js";

const allowedMimeTypes = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
];

const storage =
  multer.memoryStorage();

const fileFilter = (
  req,
  file,
  callback
) => {
  if (
    !allowedMimeTypes.includes(
      file.mimetype
    )
  ) {
    return callback(
      new Error(
        "Only PDF, JPG, PNG and WEBP files are allowed."
      ),
      false
    );
  }

  callback(null, true);
};

const multerUpload =
  multer({
    storage,

    limits: {
      fileSize:
        10 * 1024 * 1024,
    },

    fileFilter,
  });

// Same API as multer (upload.single / upload.array / upload.fields), but every accepted
// file is compressed right after it is received, before any controller stores it.
export const upload = {
  single: (field) => [multerUpload.single(field), compressUploads],
  array: (field, max) => [multerUpload.array(field, max), compressUploads],
  fields: (fields) => [multerUpload.fields(fields), compressUploads],
  any: () => [multerUpload.any(), compressUploads],
};
