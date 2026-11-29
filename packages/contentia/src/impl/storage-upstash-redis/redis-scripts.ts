// ---------------------------------------------------------------------------
// Lua scripts behind every write of the repository. Redis runs a script as one
// atomic step: no other command runs between its check and its write. Each
// script names every key it touches in `KEYS`.
//
// An object is a hash with two fields: `content`, the serialized content, and
// `revision`, a write counter that starts at 1. Every folder has a child index,
// a set holding one entry per child: `f:<name>.<ext>` for an object, `d:<name>`
// for a folder. The scripts that add or remove a key update the index of the
// folder it sits in, so the index always matches the keys.
// ---------------------------------------------------------------------------

/**
 * Shared by the scripts that write a folder chain. `link_folders(k, a)` reads `KEYS` from `k` on as
 * pairs: a folder's marker, which it sets when missing, and the child index of the folder above it,
 * to which it adds `ARGV[a]`, `ARGV[a + 1]`, … in turn.
 */
const LINK_FOLDERS = `
local function link_folders(k, a)
  local i = 0
  while k + 2 * i <= #KEYS do
    redis.call('SET', KEYS[k + 2 * i], '', 'NX')
    redis.call('SADD', KEYS[k + 2 * i + 1], ARGV[a + i])
    i = i + 1
  end
end
`;

/**
 * Create an object unless its key is taken under any extension.
 *
 * - `KEYS[1..n]`: the object's key under every registered extension.
 * - `KEYS[n+1]`: the child index of the object's folder.
 * - `KEYS[n+2..]`: the folders above the object as `link_folders` pairs, top down.
 * - `ARGV`: `n`, the index in `KEYS` of the key to write, the content, the object's entry, then the
 *   entry of each folder above it.
 *
 * Returns 1 when it created the object, 0 when the key was taken.
 */
export const CREATE_SCRIPT = `${LINK_FOLDERS}
local n = tonumber(ARGV[1])
for i = 1, n do
  if redis.call('EXISTS', KEYS[i]) == 1 then return 0 end
end
redis.call('HSET', KEYS[tonumber(ARGV[2])], 'content', ARGV[3], 'revision', 1)
redis.call('SADD', KEYS[n + 1], ARGV[4])
link_folders(n + 2, 5)
return 1
`;

/**
 * Update an object's content, when it is at the given revision.
 *
 * - `KEYS[1]`: the object.
 * - `ARGV`: the content, then the revision it must be at, or `''` for any.
 *
 * Returns the new revision, 0 when the object is at another revision, -1 when it doesn't exist.
 */
export const UPDATE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
if ARGV[2] ~= '' and redis.call('HGET', KEYS[1], 'revision') ~= ARGV[2] then return 0 end
redis.call('HSET', KEYS[1], 'content', ARGV[1])
return redis.call('HINCRBY', KEYS[1], 'revision', 1)
`;

/**
 * Create or update an object.
 *
 * - `KEYS[1]`: the object; `KEYS[2]`: the child index of its folder.
 * - `KEYS[3..]`: the folders above the object as `link_folders` pairs, top down.
 * - `ARGV`: the content, the object's entry, then the entry of each folder above it.
 *
 * Returns the new revision.
 */
export const UPSERT_SCRIPT = `${LINK_FOLDERS}
redis.call('HSET', KEYS[1], 'content', ARGV[1])
local revision = redis.call('HINCRBY', KEYS[1], 'revision', 1)
redis.call('SADD', KEYS[2], ARGV[2])
link_folders(3, 3)
return revision
`;

/**
 * Create a folder and the folders above it.
 *
 * - `KEYS`: the folders as `link_folders` pairs, top down.
 * - `ARGV`: the entry of each folder.
 *
 * Returns 1.
 */
export const CREATE_FOLDER_SCRIPT = `${LINK_FOLDERS}
link_folders(1, 1)
return 1
`;

/**
 * Delete an object.
 *
 * - `KEYS[1]`: the object; `KEYS[2]`: the child index of its folder.
 * - `ARGV`: the object's entry.
 *
 * Returns 1 when it deleted the object, 0 when there was none.
 */
export const REMOVE_OBJECT_SCRIPT = `
local removed = redis.call('DEL', KEYS[1])
redis.call('SREM', KEYS[2], ARGV[1])
return removed
`;

/**
 * Delete a folder when nothing sits in it.
 *
 * - `KEYS[1]`: the folder's marker; `KEYS[2]`: its child index; `KEYS[3]`: the child index of the
 *   folder above it.
 * - `ARGV`: the folder's entry.
 *
 * Returns `'removed'`, `'not_empty'` when its child index has an entry, or `'missing'` when there is
 * no marker.
 */
export const REMOVE_FOLDER_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 'missing' end
if redis.call('SCARD', KEYS[2]) > 0 then return 'not_empty' end
redis.call('DEL', KEYS[1])
redis.call('SREM', KEYS[3], ARGV[1])
return 'removed'
`;
