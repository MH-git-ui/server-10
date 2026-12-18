import { extname } from "node:path";

export const maxProductBytes = 10 * 1024 * 1024;
export const allowedFileTypes = ["zip", "fig", "pdf", "epub", "png", "jpg", "jpeg", "svg", "psd", "pptx"];

export class ProductInputError extends Error {}

function field(value: unknown, label: string, min: number, max: number) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length < min || text.length > max) throw new ProductInputError(`${label} must be between ${min} and ${max} characters.`);
  return text;
}

function webImageUrl(value: string, label: string) {
  const url = value.length <= 2048 ? URL.parse(value.trim()) : null;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new ProductInputError(`${label} must be a valid HTTP or HTTPS image URL.`);
  }
  return url.href;
}

function price(value: unknown, label: string) {
  const entered = typeof value === "string" ? value.trim() : "";
  const text = entered.startsWith(".") ? `0${entered}` : entered;
  const [whole, fraction = ""] = text.split(".");
  const minorUnits = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!/^\d+(\.\d{1,2})?$/.test(text) || !Number.isSafeInteger(minorUnits)) {
    throw new ProductInputError(`${label} must be a nonnegative amount with up to two decimal places.`);
  }
  return minorUnits;
}

function commaList(value: unknown, label: string, required: boolean) {
  if (value === undefined && !required) return [];
  if (typeof value !== "string") throw new ProductInputError(`Enter ${label.toLowerCase()} as comma-separated text.`);
  const entries = [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))];
  if ((required && entries.length === 0) || entries.length > 10 || entries.some((item) => item.length > 40)) {
    throw new ProductInputError(`${label} must contain ${required ? "1–10" : "up to 10"} entries, each no longer than 40 characters.`);
  }
  return entries;
}

export function validateProductDetails(body: Record<string, unknown>) {
  const name = field(body.name, "Product name", 2, 120);
  const category = field(body.category, "Category", 1, 64);
  const shortDescription = field(body.shortDescription, "Short description", 10, 240);
  const description = field(body.description, "Full description", 20, 5000);
  const thumbnailUrl = webImageUrl(field(body.thumbnailUrl, "Thumbnail", 1, 2048), "Thumbnail");
  const previews = typeof body.previewImageUrls === "string" ? body.previewImageUrls.split(/\r?\n/).map((value) => value.trim()).filter(Boolean) : [];
  if (previews.length < 1 || previews.length > 6) throw new ProductInputError("Provide one to six preview image URLs.");
  const previewImageUrls = [...new Set(previews.map((url) => webImageUrl(url, "Preview image")))];
  const priceInMinorUnits = price(body.price, "Regular price");
  const discount = body.discountPrice === undefined || body.discountPrice === "" ? null : price(body.discountPrice, "Discount price");
  if (discount !== null && discount >= priceInMinorUnits) throw new ProductInputError("The discount price must be less than the regular price.");
  const tags = commaList(body.tags, "Tags", true);
  const software = commaList(body.software, "Software", false);
  return { name, category, shortDescription, description, thumbnailUrl, previewImageUrls, priceInMinorUnits, discountPriceInMinorUnits: discount, tags, software };
}

export function validateProductFields(body: Record<string, unknown>) {
  const details = validateProductDetails(body);
  const submissionKey = typeof body.submissionKey === "string" ? body.submissionKey : "";
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(submissionKey)) {
    throw new ProductInputError("The submission identifier is invalid. Reload the form and try again.");
  }
  return { submissionKey, ...details };
}

export function productFileType(filename: string) {
  const type = extname(filename).slice(1).toLowerCase();
  if (!allowedFileTypes.includes(type)) throw new ProductInputError(`Choose a supported file type (${allowedFileTypes.join(", ")}).`);
  return type;
}

function matchesSignature(type: string, contents: Buffer) {
  const starts = (signature: number[]) => contents.subarray(0, signature.length).equals(Buffer.from(signature));
  const zip = starts([0x50, 0x4b, 0x03, 0x04]) || starts([0x50, 0x4b, 0x05, 0x06]);
  switch (type) {
    case "zip": case "pptx": case "epub": return zip;
    case "fig": return zip || contents.subarray(0, 8).toString() === "fig-kiwi";
    case "pdf": return contents.subarray(0, 1024).includes(Buffer.from("%PDF-"));
    case "png": return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "jpg": case "jpeg": return starts([0xff, 0xd8, 0xff]);
    case "psd": return contents.subarray(0, 4).toString() === "8BPS";
    case "svg": return /<svg(?:\s|>)/i.test(contents.subarray(0, 4096).toString("utf8"));
    default: return false;
  }
}

export function validateProductFile(file: Express.Multer.File | undefined) {
  if (!file || file.size === 0) throw new ProductInputError("Choose a digital product file.");
  if (file.size > maxProductBytes) throw new ProductInputError("The digital product file must be at most 10 MB.");
  const fileType = productFileType(file.originalname);
  if (!matchesSignature(fileType, file.buffer)) throw new ProductInputError("The file contents do not match its extension.");
  return { fileType, fileSizeBytes: file.size, originalFileName: file.originalname.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200) };
}
