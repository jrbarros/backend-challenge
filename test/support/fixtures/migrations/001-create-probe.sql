create table probe (
  id uuid primary key default gen_random_uuid(),
  v text not null
);
