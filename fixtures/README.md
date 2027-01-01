# FIXTURES, not a live server

Everything under `fixtures/` and `test/fake-hypersona.ts` is a checked-in fixture.

- `todo-1.0.0/Todo.schema.json` and `Todo.context.jsonld` are recorded copies of what ShapeHub serves for package `todo` 1.0.0 (`src/main/resources/shapehub/todo-1.0.0.ttl`). `test/generated/todo-1.0.0.ts` is the binding typegen writes from them, which most sync and client tests use. They are not fetched at test time and are not re-verified against a running server by CI.
- `todo-1.6.0/Todo.schema.json` and `Todo.context.jsonld` are copies of what the hosted service served for package `todo` 1.6.0 at `https://app.hypersona.org/shapes/todo/1.6.0/` on 29 Dec 2026. `test/skill.test.ts` pulls the agent skill's to-do manifest against them, and `npm run generate` writes `src/generated/todo.ts` from them.
- The Todo status concept scheme is not copied here. Typegen reads `src/main/resources/shapehub-documents/todo/status/1.0.0.jsonld`.
- `test/fake-hypersona.ts` is an in-memory fake of the storage, search and shape endpoints. It has no authentication, no OAuth, no tokens and no consent or grant checks. A passing test against it says nothing about authorization.
- `docs-1.0.0/Suggestion.schema.json` and `Suggestion.context.jsonld` are recorded copies of what ShapeHub serves for the `Suggestion` shape of package `docs` 1.0.0 (`src/main/resources/shapehub/docs-1.0.0.ttl`), recorded from a local server on 19 Nov 2026. The sync tests use them for links, several values and nested nodes.
