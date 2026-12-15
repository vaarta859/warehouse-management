-- AlterTable
ALTER TABLE "User" ADD COLUMN     "canViewInward" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "canViewOutward" BOOLEAN NOT NULL DEFAULT true;
