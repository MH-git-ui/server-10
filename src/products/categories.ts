import { MongoServerError } from "mongodb";
import type { Db } from "mongodb";

const defaults = [
  { _id: "website-templates", name: "Website templates" },
  { _id: "ui-kits", name: "UI kits" },
  { _id: "source-code", name: "Source code" },
  { _id: "graphics", name: "Graphics" },
  { _id: "illustrations", name: "Illustrations" },
  { _id: "e-books", name: "E-books" },
  { _id: "presentation-templates", name: "Presentation templates" },
];

type Category = { _id: string; name: string; active: boolean; revision?: number };
const initializedDatabases = new WeakMap<Db, Promise<void>>();
const nameCollation = { locale: "en", strength: 2 };
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class CategoryError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function readName(value: unknown) {
  const name = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  if (!name || name.length > 64) throw new CategoryError("Enter a category name of up to 64 characters.");
  return name;
}

function readSlug(value: unknown) {
  if (typeof value !== "string" || value.length > 64 || !slugPattern.test(value)) {
    throw new CategoryError("Use a slug of up to 64 characters with lowercase letters, digits, and single hyphens.");
  }
  return value;
}

function defaultSlug(name: string) {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function categoryView({ _id, name, active, revision }: Category) {
  return { slug: _id, name, active, revision: revision ?? 0 };
}

function duplicateCategory(error: unknown): never {
  if (error instanceof MongoServerError && error.code === 11000) {
    throw new CategoryError("A category already uses that name or slug.", 409);
  }
  throw error;
}

export async function findCategorySlugsByName(database: Db, pattern: RegExp) {
  const records = await database.collection<Category>("categories")
    .find({ name: pattern }, { projection: { _id: 1 }, maxTimeMS: 3_000 })
    .toArray();
  return records.map(({ _id }) => _id);
}

export function createProductCategories(database: Db) {
  const categories = database.collection<Category>("categories");

  function initialize() {
    let pending = initializedDatabases.get(database);
    if (!pending) {
      pending = (async () => {
        await categories.bulkWrite(defaults.map((category) => ({
          updateOne: { filter: { _id: category._id }, update: { $setOnInsert: { name: category.name, active: true } }, upsert: true },
        })));
        await categories.createIndex({ name: 1 }, { unique: true, collation: nameCollation, name: "category_name_unique" });
      })().catch((error) => {
        initializedDatabases.delete(database);
        throw error;
      });
      initializedDatabases.set(database, pending);
    }
    return pending;
  }

  return {
    async listActive() {
      await initialize();
      const records = await categories.find({ active: true }).collation(nameCollation).sort({ name: 1, _id: 1 }).toArray();
      return records.map(({ _id, name }) => ({ slug: _id, name }));
    },
    async isActive(slug: string) {
      await initialize();
      return Boolean(await categories.findOne({ _id: slug, active: true }, { projection: { _id: 1 } }));
    },
    async listAll() {
      await initialize();
      const records = await categories.find().collation(nameCollation).sort({ name: 1, _id: 1 }).toArray();
      return records.map(categoryView);
    },
    async create(body: Record<string, unknown>) {
      const name = readName(body.name);
      const slug = readSlug(body.slug === undefined || body.slug === "" ? defaultSlug(name) : body.slug);
      await initialize();
      const category = { _id: slug, name, active: true, revision: 0 };
      try {
        await categories.insertOne(category);
      } catch (error) {
        duplicateCategory(error);
      }
      return categoryView(category);
    },
    async update(slugInput: unknown, body: Record<string, unknown>) {
      const slug = readSlug(slugInput);
      const name = readName(body.name);
      const { active, revision } = body;
      if (typeof active !== "boolean") throw new CategoryError("Select an active or inactive status.");
      if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) {
        throw new CategoryError("Reload the category before editing.");
      }
      await initialize();
      const revisionFilter = revision === 0
        ? { $or: [{ revision: 0 }, { revision: { $exists: false } }] }
        : { revision };
      const category = await categories.findOneAndUpdate(
        { _id: slug, ...revisionFilter },
        { $set: { name, active, revision: revision + 1 } },
        { returnDocument: "after" },
      ).catch(duplicateCategory);
      if (category) return categoryView(category);
      if (!await categories.findOne({ _id: slug }, { projection: { _id: 1 } })) throw new CategoryError("Category not found.", 404);
      throw new CategoryError("This category has changed. Reload before saving.", 409);
    },
  };
}
