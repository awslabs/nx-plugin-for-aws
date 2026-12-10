# Fixtures

Frozen copies of files a released version vended, for migration specs to seed a
workspace with. A migration converges on what the generators write today, and
proving that needs the file a user actually holds, formatting and all.

These live outside `src` because the `compile` target ships everything under
`src` that is not a `.ts` file (`project.json`, the `**/!(*.ts)` asset glob), and
a fixture is for the specs rather than for users.
