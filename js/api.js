const ANILIST_URL = "https://graphql.anilist.co";
const MINUTE = 60 * 1000;

// How many searches are left in the current minute, taken from AniList's response headers
let quotaLeft = RATE_LIMIT;
let quotaResetAt = 0;

// Called every second while waiting for AniList's limit, with the seconds left (0 when done)
let onRateLimitWait = () => {};

function updateQuota(res, sentAt) {
  if (res.status === 429) {
    const reset = Number(res.headers.get("X-RateLimit-Reset")) * 1000;
    const wait = reset ? clamp(reset - Date.now(), 0, MINUTE) : MINUTE;
    quotaLeft = 0;
    quotaResetAt = Date.now() + wait + 1000;
    return;
  }
  if (sentAt >= quotaResetAt) quotaResetAt = sentAt + MINUTE + 1000;
  const left = res.headers.get("X-RateLimit-Remaining");
  if (left !== null) quotaLeft = Number(left);
}

// Returns how many searches can be sent now, waiting for the next minute if there are none
async function waitForQuota() {
  if (Date.now() < quotaResetAt && quotaLeft > 0) return quotaLeft;
  while (Date.now() < quotaResetAt) {
    onRateLimitWait(Math.ceil((quotaResetAt - Date.now()) / 1000));
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  onRateLimitWait(0);
  return RATE_LIMIT;
}

async function gql(query, variables = {}) {
  for (let attempt = 0; ; attempt++) {
    await waitForQuota();
    const sentAt = Date.now();
    const res = await fetch(ANILIST_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    updateQuota(res, sentAt);
    if (res.status === 429 && attempt < MAX_RETRIES) continue;

    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.errors) throw new Error(json?.errors?.[0]?.message || `AniList API error (${res.status})`);
    return json;
  }
}

async function fetchUserEntries(username) {
  const query = `
    query ($username: String) {
      MediaListCollection(userName: $username, type: ANIME) {
        lists {
          entries {
            score
            media {
              id
              title { romaji }
              coverImage { large }
              genres
              format
              popularity
              tags { name rank isMediaSpoiler }
              relations { edges { relationType node { id popularity } } }
            }
          }
        }
      }
    }`;
  return gql(query, { username });
}

// Asks for one page of several searches in a single request.
// AniList blocks many requests sent at once, but each search still counts toward its limit.
async function fetchSearchPages(searches, page) {
  const params = searches.map((_, i) => `$v${i}: String`).join(", ");
  const fields = searches.map(({ type }, i) => `
      s${i}: Page(page: $page, perPage: $perPage) {
        media(${type === "genre" ? "genre_in" : "tag_in"}: [$v${i}], type: ANIME, sort: POPULARITY_DESC) { ...candidate }
      }`).join("");
  const query = `
    query ($page: Int, $perPage: Int, ${params}) {${fields}
    }
    fragment candidate on Media {
      id title { romaji } coverImage { large }
      genres format episodes duration popularity tags { name rank isMediaSpoiler }
      relations { edges { relationType node { id popularity } } }
    }`;
  const variables = { page, perPage: PER_PAGE };
  searches.forEach(({ value }, i) => { variables[`v${i}`] = value; });
  const res = await gql(query, variables);
  return searches.map((_, i) => res.data[`s${i}`].media);
}

// Takes a list of { type, value, pages } and returns the anime found for each one, in the same order.
// Saved answers are used first. If any search fails, the error stops the whole run.
async function fetchCandidates(searches) {
  const lists = searches.map(() => []);
  let active = searches.map((_, i) => i);

  for (let page = 1; active.length; page++) {
    const pageLists = new Map();
    const missing = [];
    for (const i of active) {
      const saved = await readCache(cacheKey(searches[i], page));
      if (saved) pageLists.set(i, saved);
      else missing.push(i);
    }

    while (missing.length) {
      const batch = missing.splice(0, Math.min(await waitForQuota(), MAX_SEARCHES_PER_REQUEST));
      const found = await fetchSearchPages(batch.map(i => searches[i]), page);
      batch.forEach((i, n) => {
        pageLists.set(i, found[n]);
        writeCache(cacheKey(searches[i], page), found[n]);
      });
    }

    pageLists.forEach((list, i) => lists[i].push(...list));
    active = active.filter(i => page < searches[i].pages && pageLists.get(i).length === PER_PAGE);
  }

  return lists;
}

function cacheKey({ type, value }, page) {
  return `${type}:${value}:${PER_PAGE}:${page}`;
}
