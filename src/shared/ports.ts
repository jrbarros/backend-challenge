// The two things the domain and the use cases take from the outside, so a test can hand them a fixed one: time and identifiers.
export interface IdGenerator {
  next(): string;
}
export interface Clock {
  now(): Date;
}

// UUIDv7: the first 48 bits are the time, so ids sort by creation and index pages stay dense.
export const uuidV7: IdGenerator = { next: () => Bun.randomUUIDv7() };
export const systemClock: Clock = { now: () => new Date() };
