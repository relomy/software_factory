import base from "ts-standard/prettier.json" with { type: "json" };

// The shared config pins trailingComma "all"; this repo keeps "es5" so adoption
// reformats nothing.
export default { ...base, trailingComma: "es5" };
