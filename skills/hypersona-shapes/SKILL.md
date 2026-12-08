---
name: hypersona-shapes
description: Write, check, draft-publish and release a Hypersona shape package, with descriptions, examples and skills. Use when a person wants a new kind of data on ShapeHub, wants to change one they published, or wants to add rules that agents follow when they write that kind.
---

# Write a shape package

A shape is a kind of document a person keeps in Hypersona, such as a to-do or a recipe. A package holds one or more shapes and choice lists, and ShapeHub publishes it at `https://shapehub.org/{developer}/{name}@{version}`. The older address `{base}/shapes/{developer}/{name}/{version}` names the same version and keeps working. Apps and agents that use the same shape can read each other's data, so a shape is a contract: write it for the people and agents who will use it, not only for your app.

`{base}` is `https://app.hypersona.org` for the hosted service. Use `https://app.staging.hypersona.org` only when the person says so.

## Rules

- Reuse before you write. A listed shape that fits loosely is better than a new one that fits exactly.
- A published version never changes. Change something by publishing a new version. A new class or a new parent is a new major version.
- Describe every shape and every field. People read the descriptions on ShapeHub, and agents read them in `get_shape`.
- Give every shape an example. The check validates it against the shape, and agents copy it.
- Put rules an agent must follow in a skill, not in a description. A description says what something is; a skill says what to do.
- Use made-up data in examples. Never a real name, address or email.
- Never print or commit the publish token in `HYPERSONA_PUBLISH_TOKEN`.

## 1. Look for a shape first

List what ShapeHub holds with `GET {base}/shapes`, or the `shapes` tool over MCP. Read a candidate with `get_shape`: it answers the shape's description, fields, examples and skills. If one fits, depend on it in `hypersona.json` under `dependencies` and stop here.

## 2. Set up the manifest

The package lives in the app's `hypersona.json` under `publish`, next to the app's other kinds:

```json
{
  "$schema": "https://hypersona.org/schemas/hypersona.json/v1.json",
  "manifestVersion": 1,
  "developer": "noor",
  "publish": { "name": "pantry", "version": "1.0.0", "files": ["shapes/pantry.ttl"] },
  "generate": { "kinds": { "Item": "pantry/Item" } }
}
```

The files write shapes with relative IRIs, such as `<#Item>`, and leave out the `hsd:Package` node: `hypersona build`, `check` and `publish` add it from the manifest, so the same files publish to staging and production.

## 3. Write the shapes

```turtle
@prefix hsd:    <https://hypersona.org/sdk/domain#> .
@prefix rdfs:   <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos:   <http://www.w3.org/2004/02/skos/core#> .
@prefix xsd:    <http://www.w3.org/2001/XMLSchema#> .
@prefix schema: <https://schema.org/> .

<#Item> a hsd:Shape ;
    hsd:name "Item" ;
    rdfs:label "Item" ;
    rdfs:comment "One kind of food in the pantry, with how much is left." ;
    hsd:targetClass schema:Product ;
    hsd:property <#Item-name>, <#Item-amount>, <#Item-unit> ;
    skos:example <#Item-example> ;
    hsd:skill <#counting-items> .

<#Item-name> a hsd:Property ;
    rdfs:label "name" ;
    rdfs:comment "What the food is called, as the person says it." ;
    hsd:path schema:name ;
    hsd:datatype xsd:string ;
    hsd:minCount 1 ;
    hsd:maxCount 1 .

<#Item-amount> a hsd:Property ;
    rdfs:label "amount" ;
    rdfs:comment "How much is left, counted in the unit." ;
    hsd:path schema:value ;
    hsd:datatype xsd:integer ;
    hsd:maxCount 1 .

<#Item-unit> a hsd:Property ;
    rdfs:label "unit" ;
    rdfs:comment "How the amount is counted. Pieces when left out." ;
    hsd:path schema:unitText ;
    hsd:enumeration <#Unit> ;
    hsd:maxCount 1 .

<#Unit> a hsd:Enumeration ;
    rdfs:label "Unit" ;
    rdfs:comment "How an amount is counted." ;
    hsd:member <#Grams>, <#Pieces> .

<#Grams> rdfs:label "Grams" .
<#Pieces> rdfs:label "Pieces" .
```

- **Descriptions** are `rdfs:comment` on a shape, a field or a choice list, at most 500 characters each. On a field, `sh:description` wins over `rdfs:comment` when both are there. Write one or two plain sentences: what it is, and what a value looks like.
- Reuse a class and paths from schema.org or another shared vocabulary where one fits.

## 4. Add an example

An example is a node of the shape's class, linked with `skos:example`. Its IRI starts with the version's address, so write it as `<#Item-example>`, and write any nested node inside it as `[ ... ]`. Give it a name with `rdfs:label` (at most 80 characters) and say what it shows with `rdfs:comment`: ShapeHub lists examples by name, and `get_shape` gives each one as a JSON-LD document an agent can copy.

```turtle
<#Item-example> a schema:Product ;
    rdfs:label "Rice, half a bag" ;
    rdfs:comment "An item counted in grams." ;
    schema:name "Rice" ;
    schema:value 500 ;
    schema:unitText <#Grams> .
```

A shape has at most 5 examples of at most 200 statements each. The check refuses an example that does not fit the shape (`example_does_not_fit`), with the reason.

## 5. Add skills

A skill is the rules an agent follows when it works with the shape: naming, units, what never to do. Attach it to a shape with `hsd:skill`, or to the whole package.

```turtle
<#counting-items> a hsd:Skill ;
    hsd:name "counting-items" ;
    rdfs:comment "Use when you add an item or change how much of it is left." ;
    hsd:instructions """Write the amount as a whole number in the unit the item already has.
Never change the unit of an item that has one: add a new item instead.""" .
```

- `hsd:name`: lower-case letters, digits and single hyphens, at most 64 characters, unique in the package.
- `rdfs:comment`: when an agent should use the skill, at most 1024 characters.
- `hsd:instructions`: the rules in Markdown, at most 8 KB.
- At most 10 skills in a package.
- For a skill of the whole package, attach it to the package's address, which is `<../pantry>` from the files (the package name after `../`): `<../pantry> hsd:skill <#pantry-conventions> .` Do not give that node a type: the manifest writes the package node.

Agents of the developer's own account get a shape's skills, and the package's, in `get_shape`, as reference about the data. Another person's agent does not get them from `get_shape`, even after Hypersona reviewed the package. Each skill is also served as `https://shapehub.org/{developer}/{name}@{version}/skills/{skill}/SKILL.md`, and at the older address `{base}/shapes/{developer}/{name}/{version}/skills/{skill}/SKILL.md`.

## 6. Check

```shell
npx hypersona check
```

It prints `✓` and the version's address when the package is fine, or `✗` and one line per finding: `✗` for an error, `!` for a hint, each with its code. Add `--json` to read `errors`, `hints` and `changes` as fields. Fix every error and read every hint. The codes for descriptions, examples and skills:

| Code | Means |
| --- | --- |
| `description_too_long` | A description is over 500 characters. |
| `too_many_examples` | A shape has more than 5 examples. |
| `example_not_a_node` | An example is not a node under the version's address, or has no statements. |
| `example_too_large` | An example has more than 200 statements. |
| `example_name_too_long` | An example's name is over 80 characters. |
| `example_does_not_fit` | An example breaks its shape. The message says how. |
| `invalid_skill` | A skill misses its name, its when, or its instructions, or two skills share a name. |
| `too_many_skills` | The package has more than 10 skills. |
| `no_description` (hint) | Shapes without a description. |
| `no_example` (hint) | Shapes without an example. |

`npx hypersona build --base {base}` prints the Turtle that `check` sends, with every IRI resolved. Over MCP, `check_package` takes that Turtle and answers the same codes.

## 7. Try it as a draft

```shell
npx hypersona publish --draft
npx hypersona pull
```

A draft sits at the version's final address. Only the developer's own apps and agents can use it, and publishing the draft again replaces it, so try the kind in the app and change the files as often as needed. Data stored against an earlier draft stays readable; a write that no longer fits is refused with the reason.

## 8. Release

```shell
npx hypersona release
```

Release fixes the draft as the published version. From then on it never changes: the next change is a new version in `publish.version`. `publish` without `--draft` publishes at once. Running `check` or `publish` again on a released version with the same statements does nothing and exits 0, so CI can run it on every push.

`npx hypersona status` tells whether the version is still a draft. The person can also release it themselves with the Release button on the package's page under Your shapes in Hypersona.

Publishing is publication: ask the person before you release, and before the first publish without `--draft`.

## Check your work

- Every shape, field and choice list has a description, and `check` gives no `no_description` hint.
- Every shape has an example, and `check` gives no `no_example` hint.
- Rules live in skills; descriptions only say what things are.
- `get_shape` on a shape of the draft shows its description, examples and skills.
- No real personal data, and no token, in the files or the commit.
