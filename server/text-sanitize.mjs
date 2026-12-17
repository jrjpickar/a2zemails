// Shared write-path sanitizer for a2z_private. Postgres rejects NUL (U+0000) in text and
// jsonb (SQLSTATE 22P05 "unsupported Unicode escape sequence") and rejects lone UTF-16
// surrogates in jsonb. Removes them; does not substitute U+FFFD. Valid surrogate pairs
// (emoji and similar) are kept.
const UNSAFE=/\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function cleanText(value) {
 return typeof value==='string'?value.replace(UNSAFE,''):value;
}

// Returns new data. Plain objects and arrays are rebuilt; keys are cleaned too.
// Numbers, booleans, null and non-plain objects (Date, Buffer, class instances) pass through.
export function cleanDeep(value) {
 if (typeof value==='string') return cleanText(value);
 if (Array.isArray(value)) return value.map(cleanDeep);
 if (value&&typeof value==='object') {
  const proto=Object.getPrototypeOf(value);
  if (proto===Object.prototype||proto===null) {
   const out={};
   for (const [key,item] of Object.entries(value)) out[cleanText(key)]=cleanDeep(item);
   return out;
  }
 }
 return value;
}
