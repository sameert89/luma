CREATE TABLE AdminAccount (
    Id INTEGER PRIMARY KEY CHECK (Id = 1),
    Username TEXT NOT NULL,
    PasswordHash TEXT NOT NULL,
    AnonymousRandom INTEGER NOT NULL DEFAULT 0 CHECK (AnonymousRandom IN (0, 1))
);
