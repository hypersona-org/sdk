# Shape features typegen reads

Typegen (`hypersona typegen`, `generateShapeModule`) reads the JSON Schema and JSON-LD context ShapeHub serves for a shape. The table lists each construct and whether typegen accepts it, with the case that shows it. `test/typegen.test.ts` renders it from the package's own tests and fails when this file drifts; `npm run generate:support` rewrites it. The developer docs show the same table on the TypeScript SDK reference page, read from this file in the installed package.

<!-- generated:typegen-shape-features -->
| Feature | Support | Code | What the test shows |
| --- | --- | --- | --- |
| string | supported |  | The `todo` 1.0.0 shape gives a required `name: string`. |
| date-time string | supported |  | A string with `format: date-time` and the pattern beside it is accepted. The emitted type is `string`. |
| date string | supported |  | A string with `format: date`, or one without a format whose context term has `@type` `xsd:date`, as ShapeHub serves it. It is written as an `xsd:date`. The emitted type is `string`. |
| string enumeration | supported |  | A local `$ref` to a string enum becomes a union of short names. The full IRI is not a member of that type. |
| required property | supported |  | A property listed in `required` is emitted without `?`. |
| optional property (0..1) | supported |  | A property absent from `required` is emitted as optional (`endTime?: string`). |
| sensitive annotation | supported |  | `sensitive: true` is copied onto the interface as `/** @sensitive */` and onto the binding as `sensitive: true`. `sensitive: false` leaves the property unmarked. |
| boolean | supported |  | A property of `type: boolean` is emitted as `boolean`. |
| IRI string | supported |  | A string with `format: uri`, which ShapeHub emits for a property whose value is an IRI, is emitted as `string` of kind `iri`. The context term gives the IRI of the property. |
| several values | supported |  | A property of `type: array`, which ShapeHub emits for a property without `maxCount 1`, is emitted as an array of its items and marked `many`. The values come in no particular order. |
| nested node | supported |  | `oneOf` a link or a local node definition, which ShapeHub emits for an `hsd:nodeShape` property, is emitted as an interface of its own and bound as kind `node` with the nested properties. The nested shape's context term gives their IRIs. |
| minLength on a plain string | supported |  | `minLength` is copied onto the binding. The client refuses a shorter value before it writes. |
| minLength on a plain string with several values | supported |  | ShapeHub writes the `minLength` of a property without `maxCount 1` beside `items`. It is the shortest each value may be, so it is copied onto the binding and the client checks every value. |
| whole number with the bounds of its datatype | supported |  | An `integer` with exactly the 64-bit `minimum` and `maximum` ShapeHub emits for `xsd:integer` is emitted as `number` of kind `integer`. Other bounds are refused. |
| decimal number | supported |  | A string with exactly the pattern ShapeHub emits for `xsd:decimal` is emitted as `string` of kind `decimal`: text such as `"12.50"`, so no digit is lost. The client refuses anything else before it writes. |
| sensitive annotation on an enumeration | supported |  | `sensitive: true` on an enumeration property is copied onto the interface and the binding. |
| unions | refused | `keyword` | A property set to `oneOf` string or integer. |
| arrays of arrays | refused | `type` | A property of `type: array` whose items are arrays. |
| nested objects | refused | `type` | A property of `type: object`. |
| references to something that is not a definition | refused | `ref` | A `$ref` that is not a local `#/$defs` enumeration. |
| non-string enumerations | refused | `enum` | An enumeration whose members are numbers. |
| enumeration members the context does not define | refused | `enum-context` | A string enum member with no IRI in the context. |
| a second context term that no nested node uses | refused | `multiple-contexts` | A context document with a second top-level term. |
| a property the context does not map | refused | `context` | A property removed from the shape context. |
| minLength on a date-time | refused | `keyword` | A `minLength` on a string with a `format`. It is carried only on a plain string. |
| minLength that is not a whole number | refused | `keyword` | A string property with `minLength: 1.5`. |
| maxLength | refused | `keyword` | A string property with `maxLength`. |
| pattern on a plain string | refused | `keyword` | A `pattern` on a string that is not a date-time, other than the pattern of a decimal. |
| minimum | refused | `keyword` | An integer property with `minimum`. |
| maximum | refused | `keyword` | An integer property with `maximum`. |
| const | refused | `keyword` | A property with `const`. |
| multipleOf | refused | `keyword` | A number property with `multipleOf`. |
| a constraint on the enumeration definition | refused | `keyword` | `minLength` on the enumeration definition. |
| a constraint at the schema root | refused | `keyword` | `additionalProperties` on the schema root. |
| a schema with no title | refused | `no-title` | A schema whose `title` was removed. |
| a title that is not a plain type name | refused | `title` | A schema whose `title` is `Todo {}; alert(1); interface X`. A title becomes the name of a TypeScript type. |
| an enumeration property whose name is not a plain identifier | refused | `property` | The enumeration property renamed to `x = 1; export const injected = 1; type Y`. Its name becomes part of the name of a TypeScript type. |
| a sensitive annotation that is not a boolean | refused | `keyword` | `sensitive` set to a string. |
| a sensitive annotation on the schema root, which is not a property | refused | `keyword` | `sensitive` on the schema root. |
| a sensitive annotation on an enumeration definition | refused | `keyword` | `sensitive` on the enumeration definition. |
<!-- /generated:typegen-shape-features -->
