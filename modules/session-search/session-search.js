"use strict";

// modules/session-search/session-search.js — pure session search matcher
// (Phase AK, gap #104).
//
// The old GET /api/sessions/search (zombiebd-copy/api.js:16792) searched
// the project-memory store archives (store.search) or a sessions
// _index.json fallback, by keyword. The thin equivalent searches the live
// session registry instead — the one store, no archive index, no copy.
// This module holds only the matching itself: it runs over sessions that
// are already scoped (own sessions for a user, all for an admin) and
// already stripped (stripSession — no IP, no metadata), so the match can
// never see, or leak, anything the response must not carry. The caller
// owns scoping, stripping, model-alias masking and the ?limit= bound.

const MAX_QUERY_LENGTH = 200;

// Fields of the stripped public session shape that a keyword may match.
// model here is the alias (the route masks it first), never the real
// name — a search for a real model name finds nothing by design.
const SEARCHABLE_FIELDS = Object.freeze([
  "id",
  "conversation_id",
  "client_id",
  "editor",
  "status",
  "provider",
  "model",
]);

function normalizeQuery(query) {
  if (typeof query !== "string") return null;
  return query.trim().toLowerCase();
}

// Case-insensitive substring match over the searchable fields. An empty
// query matches every session, as the old route's empty keyword did
// (every index key contains ""). A non-string query or a non-object
// session never matches — fail-closed, never a crash.
function matchSession(session, query) {
  const q = normalizeQuery(query);
  if (q === null) return false;
  if (!session || typeof session !== "object") return false;
  if (q === "") return true;
  for (const field of SEARCHABLE_FIELDS) {
    const value = session[field];
    if (typeof value === "string" && value.toLowerCase().includes(q)) {
      return true;
    }
  }
  return false;
}

// Sessions in registry order; a non-array input is no match, never a
// crash. The route slices the result to the ?limit= bound.
function searchSessions(sessions, query) {
  if (!Array.isArray(sessions)) return [];
  return sessions.filter((s) => matchSession(s, query));
}

module.exports = {
  MAX_QUERY_LENGTH,
  SEARCHABLE_FIELDS,
  matchSession,
  searchSessions,
};
