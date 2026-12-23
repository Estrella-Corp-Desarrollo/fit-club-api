/**
 * 10K road age standards (seconds) by sex, one value per year of age.
 * Source: "Age-Grade-Tables" by Alan Jones, MaleRoadStd2025 / FemaleRoadStd2025
 * (approved by USATF MLDR on 2025-01-10), licensed CC0 1.0.
 * https://github.com/AlanLyttonJones/Age-Grade-Tables
 */

export type Sex = "M" | "F";

export const MIN_STANDARD_AGE = 18;
export const MAX_STANDARD_AGE = 90;

const TEN_K_SECONDS: Record<Sex, number[]> = {
  M: [
    1613, 1600, 1589, 1584, 1584, 1584, 1584, 1584, 1584, 1584, 1584, 1584,
    1584, 1585, 1586, 1589, 1593, 1599, 1605, 1613, 1622, 1632, 1644, 1657,
    1670, 1683, 1697, 1710, 1724, 1739, 1753, 1768, 1783, 1798, 1813, 1829,
    1845, 1861, 1878, 1895, 1912, 1929, 1947, 1965, 1983, 2002, 2021, 2041,
    2061, 2081, 2102, 2123, 2145, 2167, 2193, 2221, 2252, 2286, 2324, 2365,
    2410, 2460, 2514, 2573, 2638, 2710, 2789, 2876, 2972, 3080, 3199, 3333,
    3484,
  ],
  F: [
    1758, 1740, 1729, 1726, 1726, 1726, 1726, 1726, 1726, 1726, 1726, 1728,
    1729, 1732, 1736, 1740, 1745, 1751, 1758, 1765, 1774, 1783, 1794, 1805,
    1817, 1831, 1845, 1860, 1877, 1895, 1914, 1935, 1956, 1979, 2002, 2025,
    2049, 2073, 2098, 2124, 2150, 2177, 2205, 2233, 2262, 2292, 2323, 2354,
    2387, 2420, 2454, 2489, 2526, 2563, 2601, 2641, 2681, 2724, 2769, 2819,
    2874, 2936, 3004, 3080, 3164, 3257, 3361, 3478, 3608, 3755, 3920, 4109,
    4325,
  ],
};

/** Null outside 18–90, where the published tables are not consistent. */
export const tenKStandardSec = (sex: Sex, age: number): number | null =>
  Number.isInteger(age) && age >= MIN_STANDARD_AGE && age <= MAX_STANDARD_AGE
    ? TEN_K_SECONDS[sex][age - MIN_STANDARD_AGE]
    : null;
