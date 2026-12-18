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

type Category = { _id: string; name: string; active: boolean };

export function createProductCategories(database: Db) {
  const categories = database.collection<Category>("categories");
  let initialized: Promise<void> | undefined;

  async function initialize() {
    initialized ??= categories.bulkWrite(defaults.map((category) => ({
      updateOne: { filter: { _id: category._id }, update: { $setOnInsert: { name: category.name, active: true } }, upsert: true },
    }))).then(() => undefined).catch((error) => {
      initialized = undefined;
      throw error;
    });
    await initialized;
  }

  return {
    async listActive() {
      await initialize();
      const records = await categories.find({ active: true }).sort({ name: 1, _id: 1 }).toArray();
      return records.map(({ _id, name }) => ({ slug: _id, name }));
    },
    async isActive(slug: string) {
      await initialize();
      return Boolean(await categories.findOne({ _id: slug, active: true }, { projection: { _id: 1 } }));
    },
  };
}
