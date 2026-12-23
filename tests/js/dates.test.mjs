import assert from "node:assert/strict";
import test from "node:test";

import { addDays, dateNames } from "../../site/js/models.js";

test("dateNames: the names en-GB dates have, for every day of a leap year", () => {
  const part = (iso, options, type) =>
    new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" }).formatToParts(new Date(`${iso}T00:00:00Z`)).find((p) => p.type === type).value;
  for (let iso = "2028-01-01"; iso < "2029-01-01"; iso = addDays(iso, 1)) {
    const names = dateNames(iso);
    assert.equal(names.weekday, part(iso, { weekday: "short" }, "weekday"), iso);
    assert.equal(names.month, part(iso, { day: "numeric", month: "short" }, "month"), iso);
    assert.equal(names.long, `${part(iso, { weekday: "long" }, "weekday")} ${names.day} ${part(iso, { day: "numeric", month: "long" }, "month")}`, iso);
    assert.equal(`${names.year}-${iso.slice(5, 7)}-${String(names.day).padStart(2, "0")}`, iso);
  }
});
