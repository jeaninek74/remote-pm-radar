import caPlacesData from '../data/ca-places.json';
import caZipsData from '../data/ca-zips.json';
import { PROFILE } from '../profile';
import type { LocalArea } from '../profile';

type PlaceEntry = [string, number, number];
type ZipEntry = [string, number, number];

const CA_PLACES = caPlacesData as PlaceEntry[];
const CA_ZIPS = caZipsData as ZipEntry[];
const MILES_PER_EARTH_RADIUS = 3958.7613;

const placeCounts = new Map<string, number>();
for (const [name] of CA_PLACES) {
  const key = name.toLocaleLowerCase('en-US');
  placeCounts.set(key, (placeCounts.get(key) ?? 0) + 1);
}

const uniquePlaces = CA_PLACES
  .filter(([name]) => placeCounts.get(name.toLocaleLowerCase('en-US')) === 1)
  .sort(([left], [right]) => right.length - left.length);

const placeMatchers = uniquePlaces.map((place) => ({
  place,
  pattern: new RegExp(
    `(?<![\\p{L}\\p{N}])${escapeRegExp(place[0])}(?![\\p{L}\\p{N}])`,
    'giu',
  ),
}));

const zipCentroids = new Map(CA_ZIPS.map(([zip, lat, lon]) => [zip, { lat, lon }]));

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripCountyNames(location: string): string {
  return location.replace(/\b[\w .'-]+ county\b/gi, ' ');
}

function hasCaliforniaContext(location: string): boolean {
  return /\bCA\b/.test(location) || /\bcalif\.|\bcalifornia\b/i.test(location);
}

function placeMatches(location: string): PlaceEntry[] {
  const usedRanges: [number, number][] = [];
  const matches: PlaceEntry[] = [];

  for (const { place, pattern } of placeMatchers) {
    for (const match of location.matchAll(pattern)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (usedRanges.some(([usedStart, usedEnd]) => start < usedEnd && end > usedStart)) continue;
      usedRanges.push([start, end]);
      matches.push(place);
    }
  }

  return matches;
}

function distanceMiles(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const latitudeDelta = radians(lat2 - lat1);
  const longitudeDelta = radians(lon2 - lon1);
  const haversine =
    Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(longitudeDelta / 2) ** 2;
  return 2 * MILES_PER_EARTH_RADIUS * Math.asin(Math.sqrt(haversine));
}

export function matchLocalArea(
  locations: string[],
  area: LocalArea | null | undefined = PROFILE.localArea,
): { place: string; miles: number } | null {
  if (!area || !locations.length) return null;

  type Match = { place: string; exactMiles: number };
  const consider = (current: Match | null, place: string, lat: number, lon: number): Match | null => {
    const exactMiles = distanceMiles(area.lat, area.lon, lat, lon);
    if (exactMiles > area.radiusMiles || (current && exactMiles >= current.exactMiles)) return current;
    return { place, exactMiles };
  };
  let closest: Match | null = null;

  for (const rawLocation of locations) {
    if (!/\p{L}/u.test(rawLocation) && !/\b\d{5}\b/.test(rawLocation)) continue;
    const location = stripCountyNames(rawLocation);
    const zips = [...location.matchAll(/\b\d{5}\b/g)]
      .map((match) => match[0])
      .filter((zip) => zipCentroids.has(zip));

    if (zips.length) {
      const nearbyZip = zips.some((zip) => {
        const centroid = zipCentroids.get(zip)!;
        return distanceMiles(area.lat, area.lon, centroid.lat, centroid.lon) <= area.radiusMiles;
      });
      const placeLabel = nearbyZip ? placeMatches(location)[0]?.[0] : undefined;
      for (const zip of zips) {
        const centroid = zipCentroids.get(zip)!;
        closest = consider(closest, placeLabel ?? `ZIP ${zip}`, centroid.lat, centroid.lon);
      }
      continue;
    }

    if (!hasCaliforniaContext(location)) continue;
    for (const [place, lat, lon] of placeMatches(location)) {
      closest = consider(closest, place, lat, lon);
    }
  }

  return closest ? { place: closest.place, miles: Math.round(closest.exactMiles) } : null;
}
