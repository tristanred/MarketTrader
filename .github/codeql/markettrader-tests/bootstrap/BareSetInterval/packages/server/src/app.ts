// BAD: buildApp is no exception.
export async function buildApp() {
  const t = setInterval(() => {}, 1000);
  t.unref();
}
