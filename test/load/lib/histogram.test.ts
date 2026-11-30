import { expect, test } from "bun:test";
import { Histogram } from "./histogram";

const of = (...samples: number[]) => {
  const h = new Histogram();
  for (const s of samples) h.record(s);
  return h;
};
const ONE_TO_100 = Array.from({ length: 100 }, (_, i) => i + 1);

test("percentiles of 1..100 are exact", () => {
  const h = of(...ONE_TO_100);
  expect([
    h.percentile(50),
    h.percentile(95),
    h.percentile(99),
    h.percentile(100),
  ]).toEqual([50, 95, 99, 100]);
});

test("the percentile is the ceil(p/100 x n)-th smallest, whatever order the samples came in", () => {
  const h = of(...ONE_TO_100.toReversed());
  expect(h.percentile(1)).toBe(1);
  expect(h.percentile(7)).toBe(7); // 0.07 x 100 is 7.000000000000001 in floating point: the rank is still 7
  expect(h.percentile(29)).toBe(29);
  const thousand = of(...Array.from({ length: 1000 }, (_, i) => i + 1));
  expect(thousand.percentile(99.9)).toBe(999);
  expect(thousand.percentile(99)).toBe(990);
  expect(of(10, 20, 30).percentile(50)).toBe(20); // ceil(1.5) = the 2nd
  expect(of(10, 20, 30, 40).percentile(50)).toBe(20); // ceil(2) = the 2nd
});

test("p0 is the smallest sample and anything above 100 is the largest", () => {
  const h = of(5, 3, 9);
  expect([h.percentile(0), h.percentile(100), h.percentile(150)]).toEqual([
    3, 9, 9,
  ]);
});

test("empty histogram", () => {
  const h = new Histogram();
  expect(h.percentile(99)).toBeNaN();
  expect(h.max).toBeNaN();
  expect(h.count).toBe(0);
});

test("single sample", () => {
  const h = of(42);
  expect([
    h.percentile(1),
    h.percentile(50),
    h.percentile(99),
    h.percentile(100),
    h.max,
    h.count,
  ]).toEqual([42, 42, 42, 42, 42, 1]);
});

test("count and max follow the samples, equal ones included", () => {
  const h = of(3, 8, 8, 1);
  expect([h.count, h.max]).toEqual([4, 8]);
});

test("a sample recorded after a percentile was asked is counted by the next one", () => {
  const h = of(5, 3);
  expect(h.percentile(100)).toBe(5);
  h.record(9);
  expect(h.percentile(100)).toBe(9);
  h.record(1);
  expect(h.percentile(1)).toBe(1);
});

test("it holds far more samples than it starts with", () => {
  const h = new Histogram();
  for (let i = 1; i <= 50_000; i++) h.record(i);
  expect([h.count, h.max, h.percentile(50), h.percentile(99)]).toEqual([
    50_000, 50_000, 25_000, 49_500,
  ]);
});

test("merge adds the samples of another histogram, which keeps its own", () => {
  const a = of(1, 2, 3);
  const b = of(10, 20);
  a.percentile(50); // sorted already: the merge must unsort it
  a.merge(b);
  expect([a.count, a.max, a.percentile(100), a.percentile(60)]).toEqual([
    5, 20, 20, 3,
  ]);
  expect([b.count, b.max]).toEqual([2, 20]);
  a.merge(new Histogram());
  expect(a.count).toBe(5);
  const c = new Histogram();
  c.merge(a);
  expect([c.count, c.percentile(40)]).toEqual([5, 2]);
});

test("merging a histogram into itself doubles it and ends", () => {
  const h = of(1, 2);
  h.merge(h);
  expect([h.count, h.percentile(100)]).toEqual([4, 2]);
});

test("a sample that is not a duration is refused instead of corrupting the order", () => {
  const h = new Histogram();
  for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY])
    expect(() => h.record(bad)).toThrow(RangeError);
  expect(h.count).toBe(0);
  h.record(0);
  expect(h.count).toBe(1);
});
