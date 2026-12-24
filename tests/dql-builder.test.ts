import { describe, expect, it } from "vitest";
import {
  ARCHIVE_THRESHOLD_DAYS,
  ValidationError,
  buildNewsQuery,
  buildOrganizationQuery,
  buildPersonQuery,
  needsArchive,
  quote,
  validateDate,
  validateLanguage,
} from "../src/index.js";

describe("quote", () => {
  it("wraps and trims a value", () => {
    expect(quote("  Acme Corp \n")).toBe('"Acme Corp"');
  });

  it("escapes quotes and backslashes so a value cannot close its string", () => {
    expect(quote('a" type:Person')).toBe('"a\\" type:Person"');
    expect(quote("a\\")).toBe('"a\\\\"');
    expect(quote('\\"')).toBe('"\\\\\\""');
  });

  it.each(["a\nb", "a\rb", "a\tb", "a\x00b", "a\x1bb", "a\x7fb"])("rejects control characters in %j", (value) => {
    expect(() => quote(value)).toThrow(ValidationError);
  });

  it.each(["", "   ", 5, null, undefined])("rejects %j", (value) => {
    expect(() => quote(value as string)).toThrow(ValidationError);
  });

  it("keeps non-ASCII text", () => {
    expect(quote("Société Générale")).toBe('"Société Générale"');
  });
});

describe("validateDate", () => {
  it.each(["2026-01-31", "2024-02-29", "1999-12-01"])("accepts %s", (value) => {
    expect(validateDate(value)).toBe(value);
  });

  it.each(["2026-02-29", "2026-04-31", "2026-13-01", "2026-00-10", "0000-01-01", "2026-1-1", "2026-01-01T00:00:00Z", " 2026-01-01", "2026-01-01\n", ""])(
    "rejects %j",
    (value) => {
      expect(() => validateDate(value)).toThrow(ValidationError);
    },
  );

  it("names the field in the error", () => {
    expect(() => validateDate("x", "since")).toThrow(/^since /);
  });
});

describe("validateLanguage", () => {
  it("accepts a two-letter lowercase code", () => {
    expect(validateLanguage("en")).toBe("en");
  });

  it.each(["EN", "eng", "e", "en-US", "en\n", ""])("rejects %j", (value) => {
    expect(() => validateLanguage(value)).toThrow(ValidationError);
  });
});

describe("needsArchive", () => {
  const now = new Date("2026-12-24T23:59:59Z");

  it("uses a 150-day threshold, exclusive", () => {
    expect(ARCHIVE_THRESHOLD_DAYS).toBe(150);
    expect(needsArchive({ since: "2026-07-27" }, now)).toBe(false); // 150 days
    expect(needsArchive({ since: "2026-07-26" }, now)).toBe(true); // 151 days
  });

  it("considers either bound", () => {
    expect(needsArchive({ until: "2020-01-01" }, now)).toBe(true);
    expect(needsArchive({ since: "2020-01-01", until: "2026-12-01" }, now)).toBe(true);
    expect(needsArchive({ since: "2026-12-01", until: "2026-12-20" }, now)).toBe(false);
  });

  it("is false without dates and defaults to the current time", () => {
    expect(needsArchive({})).toBe(false);
    expect(needsArchive({ since: "2000-01-01" })).toBe(true);
  });

  it("rejects a malformed date", () => {
    expect(() => needsArchive({ since: "last week" }, now)).toThrow(ValidationError);
  });
});

describe("buildOrganizationQuery", () => {
  it("builds every filter", () => {
    expect(
      buildOrganizationQuery({
        name: "Diffbot",
        homepage: "https://www.Diffbot.com/products",
        industry: "Software",
        city: "Menlo Park",
        country: "United States",
        minEmployees: 10,
        maxEmployees: 500,
        minRevenue: 0,
        maxRevenue: 1500000.5,
        isPublic: false,
      }),
    ).toBe(
      'type:Organization name:"Diffbot" homepageUri:"diffbot.com" categories.name:"Software" ' +
        'location.city.name:"Menlo Park" location.country.name:"United States" nbEmployees>=10 ' +
        "nbEmployees<=500 revenue.value>=0 revenue.value<=1500000.5 isPublic:false",
    );
  });

  it("sorts by importance without a name or homepage", () => {
    expect(buildOrganizationQuery({ isPublic: true })).toBe("type:Organization isPublic:true sortBy:importance");
  });

  it.each([
    {},
    { homepage: "https://" },
    { name: "" },
    { minEmployees: 5, maxEmployees: 1 },
    { minRevenue: Number.NaN },
    { maxRevenue: Number.POSITIVE_INFINITY },
    { minEmployees: "1 type:Person" as unknown as number },
  ])("rejects %j", (filters) => {
    expect(() => buildOrganizationQuery(filters)).toThrow(ValidationError);
  });
});

describe("buildPersonQuery", () => {
  it("co-constrains employer and title on one current employment", () => {
    expect(buildPersonQuery({ employer: "Acme", title: "CEO", city: "Austin", country: "United States" })).toBe(
      'type:Person employments.{employer.name:"Acme" title:"CEO" isCurrent:true} ' +
        'location.city.name:"Austin" location.country.name:"United States" sortBy:importance',
    );
  });

  it("does not sort a name lookup", () => {
    expect(buildPersonQuery({ name: "Ada Lovelace" })).toBe('type:Person name:"Ada Lovelace"');
    expect(buildPersonQuery({ name: "Ada", title: "CTO" })).toBe(
      'type:Person name:"Ada" employments.{title:"CTO" isCurrent:true}',
    );
  });

  it("requires a filter", () => {
    expect(() => buildPersonQuery({})).toThrow(ValidationError);
  });
});

describe("buildNewsQuery", () => {
  it("builds every filter, newest first", () => {
    expect(
      buildNewsQuery({
        mentions: "Diffbot",
        text: "knowledge graph",
        title: "launch",
        publisher: "TechCrunch",
        language: "en",
        since: "2026-01-01",
        until: "2026-01-31",
      }),
    ).toBe(
      'type:Article tags.label:"Diffbot" text:"knowledge graph" title:"launch" siteName:"TechCrunch" ' +
        'language:"en" date>="2026-01-01" date<="2026-01-31" sortBy:date',
    );
  });

  it.each([
    {},
    { since: "2026-01-01" },
    { language: "en" },
    { text: "a", language: "english" },
    { text: "a", since: "2026-02-30" },
    { text: "a", since: "2026-02-02", until: "2026-02-01" },
    { mentions: "a\nb" },
  ])("rejects %j", (filters) => {
    expect(() => buildNewsQuery(filters)).toThrow(ValidationError);
  });
});

describe("values with no safe DQL form", () => {
  it.each([1e21, -1e21, 1e-7, Number.NaN, Infinity])("rejects the bound %d", (minRevenue) => {
    expect(() => buildOrganizationQuery({ minRevenue })).toThrow(ValidationError);
  });

  it("rejects a C1 control character", () => {
    expect(() => quote("a\u0085b")).toThrow(ValidationError);
  });
});
