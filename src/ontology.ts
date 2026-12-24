import { isJsonObject, parseJsonText, unsafeCast } from "./decode.js";
import { ValidationError } from "./errors.js";
import type { JsonObject } from "./json.js";
import type { FieldMeta, OntologyDocument } from "./types/undocumented.js";

export type { FieldMeta, OntologyDocument } from "./types/undocumented.js";

type FieldEntry = [string, FieldMeta];

/* The document comes from the server unchecked, so nothing below assumes a declared shape. */

const isEntry = (entry: [string, unknown]): entry is [string, JsonObject] => isJsonObject(entry[1]);

/** The object members of `value`; empty if it is not an object. */
function entriesOf(value: unknown): Array<[string, JsonObject]> {
  return isJsonObject(value) ? Object.entries(value).filter(isEntry) : [];
}

function namesOf(value: unknown): string[] {
  return isJsonObject(value) ? Object.keys(value).sort() : [];
}

/** The own member `name` of `container`, if it is an object. */
function memberOf(container: unknown, name: string): JsonObject | undefined {
  if (!isJsonObject(container) || !Object.hasOwn(container, name)) return undefined;
  const member = container[name];
  return isJsonObject(member) ? member : undefined;
}

export class Ontology {
  readonly data: OntologyDocument;

  constructor(data: OntologyDocument) {
    this.data = data;
  }

  /** Throws `ValidationError` if `raw` is not a JSON object. */
  static fromJson(raw: string | Uint8Array): Ontology {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    let data: unknown;
    try {
      data = parseJsonText<unknown>(text);
    } catch {
      throw new ValidationError("the ontology is not valid JSON");
    }
    if (!isJsonObject(data)) throw new ValidationError("the ontology is not a JSON object");
    return new Ontology(data);
  }

  types(): string[] {
    return namesOf(this.data.types);
  }

  composites(): string[] {
    return namesOf(this.data.composites);
  }

  enums(): string[] {
    return namesOf(this.data.enums);
  }

  taxonomies(): string[] {
    return namesOf(this.data.taxonomies);
  }

  fieldsFor(typeName: string): Record<string, FieldMeta> {
    const entry = memberOf(this.data.types, typeName) ?? memberOf(this.data.composites, typeName);
    if (!entry) throw new ValidationError(`${typeName} is not a known entity type or composite`);
    return Object.fromEntries(entriesOf(entry.fields));
  }

  static filterFields(
    fields: Record<string, FieldMeta>,
    search?: string | null,
    includeDeprecated = false,
  ): FieldEntry[] {
    const pattern = search ? new RegExp(search, "i") : null;
    const out: FieldEntry[] = [];
    for (const [name, meta] of entriesOf(fields)) {
      if (!includeDeprecated && meta.isDeprecated) continue;
      if (pattern && !pattern.test(name)) continue;
      out.push([name, meta]);
    }
    return out;
  }

  taxonomyValues(name: string, search?: string | null): string[] {
    const tax = memberOf(this.data.taxonomies, name);
    if (!tax) throw new ValidationError(`Unknown taxonomy: ${name}`);

    const pattern = search ? new RegExp(search, "i") : null;
    const out: string[] = [];

    const walkAll = (nodes: unknown): void => {
      if (Array.isArray(nodes)) for (const node of nodes) walk(node);
    };
    const walk = (node: unknown): void => {
      if (!isJsonObject(node)) return;
      const n = node.name;
      if (typeof n === "string" && (!pattern || pattern.test(n))) {
        out.push(n);
      }
      walkAll(node.children);
    };

    walkAll(tax.categories);
    return out;
  }

  enumValues(name: string): string[] {
    const enumEntry = memberOf(this.data.enums, name);
    if (!enumEntry) throw new ValidationError(`Unknown enum: ${name}`);
    const { values } = enumEntry;
    return Array.isArray(values) ? [...unsafeCast<string[]>(values)] : [];
  }

  findNamed(search: string): string[] {
    const pattern = new RegExp(search, "i");
    const found = new Set<string>();

    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const v of node) walk(v);
      } else if (node && typeof node === "object") {
        for (const [key, value] of Object.entries(node)) {
          if (key === "name" && typeof value === "string" && pattern.test(value)) {
            found.add(value);
          }
          walk(value);
        }
      }
    };

    walk(this.data);
    return [...found].sort();
  }

  static formatField(name: string, meta: FieldMeta): string {
    let typeName = meta.type ?? "?";
    if (typeName === "LinkedEntity") {
      const first = meta.leType?.[0];
      if (first) typeName = `LinkedEntity (${first})`;
    }
    const flags: string[] = [];
    if (meta.isList) flags.push("isList");
    if (meta.isComposite) flags.push("isComposite");
    if (meta.isEnum) flags.push("isEnum");
    if (meta.isDeprecated) flags.push("DEPRECATED");
    const suffix = flags.map((f) => ` [${f}]`).join("");
    return `${name}: [${typeName}]${suffix}`;
  }
}
