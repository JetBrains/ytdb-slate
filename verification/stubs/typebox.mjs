// The descriptors retain schema arguments for tests.
const make = (kind, value, options) => ({ kind, value, options });
export const Type = {
  String: (options) => make("String", undefined, options),
  Integer: (options) => make("Integer", undefined, options),
  Number: (options) => make("Number", undefined, options),
  Enum: (value) => make("Enum", value),
  Object: (value, options) => make("Object", value, options),
  Array: (value, options) => make("Array", value, options),
  Optional: (value) => make("Optional", value),
  Literal: (value) => make("Literal", value),
  Union: (value, options) => make("Union", value, options),
};
