-- totals only: what works on which model, how many people said so and on how many days
CREATE TABLE IF NOT EXISTS reports (pnp TEXT NOT NULL, code TEXT NOT NULL, value TEXT NOT NULL, name TEXT NOT NULL, model TEXT NOT NULL,
  n INTEGER NOT NULL, days INTEGER NOT NULL, first TEXT NOT NULL, last TEXT NOT NULL, PRIMARY KEY (pnp, code, value, name)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS caps (pnp TEXT PRIMARY KEY, caps TEXT NOT NULL) WITHOUT ROWID;
-- parts of PCs: what works on which model (ok = 1) and what does not; never which parts came together
CREATE TABLE IF NOT EXISTS hardware (kind TEXT NOT NULL, name TEXT NOT NULL, what TEXT NOT NULL, ok INTEGER NOT NULL,
  n INTEGER NOT NULL, days INTEGER NOT NULL, first TEXT NOT NULL, last TEXT NOT NULL, PRIMARY KEY (kind, name, what, ok)) WITHOUT ROWID;
-- thrown away after two days
CREATE TABLE IF NOT EXISTS seen (day TEXT NOT NULL, who TEXT NOT NULL, PRIMARY KEY (day, who)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS salt (day TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
