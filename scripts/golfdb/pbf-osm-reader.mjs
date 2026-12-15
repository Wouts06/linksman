// Minimal, pure-JS reader for the OSM PBF format (https://wiki.openstreetmap.org/wiki/PBF_Format),
// built on the `pbf` package (a small, pure-JS protobuf varint/field decoder with zero native
// dependencies -- same library Mapbox uses for vector tiles) so this runs on any machine with
// Node installed, no C++ toolchain or libosmium install required. Only decodes what the golf
// extraction actually needs: dense nodes and ways, with their tags and (for ways) referenced
// node ids. Relations, changesets, and all metadata (version/timestamp/user/etc.) are skipped
// entirely -- `pbf`'s readFields() auto-skips any field tag a reader function doesn't handle.
import { createReadStream } from "fs";
import { inflateSync } from "zlib";
import { PbfReader as Pbf } from "pbf";

function readBlobHeader(buf) {
  const pbf = new Pbf(buf);
  const header = { type: null, datasize: 0 };
  pbf.readFields((tag, h, pbf) => {
    if (tag === 1) h.type = pbf.readString();
    else if (tag === 3) h.datasize = pbf.readVarint();
  }, header);
  return header;
}

function readBlob(buf) {
  const pbf = new Pbf(buf);
  const blob = { raw: null, zlib_data: null };
  pbf.readFields((tag, b, pbf) => {
    if (tag === 1) b.raw = pbf.readBytes();
    else if (tag === 3) b.zlib_data = pbf.readBytes();
  }, blob);
  if (blob.raw) return Buffer.from(blob.raw);
  if (blob.zlib_data) return inflateSync(Buffer.from(blob.zlib_data));
  throw new Error("Blob has neither raw nor zlib_data (unsupported compression?)");
}

function readStringTable(buf) {
  // NOTE: index 0 is conventionally an empty string, but the encoder writes that as a REAL
  // first entry in the message itself -- manually prepending another blank entry here (an
  // earlier bug) double-counts it and shifts every subsequent key/val index off by one.
  const pbf = new Pbf(buf);
  const strings = [];
  pbf.readFields((tag, arr, pbf) => {
    if (tag === 1) arr.push(Buffer.from(pbf.readBytes()).toString("utf8"));
  }, strings);
  return strings;
}

// keys_vals: flat array of alternating stringtable-index pairs per node, each node's tag list
// terminated by a 0. Splits it back into one {key:val,...} object per node, in id order.
function splitDenseTags(keysVals, stringtable, count) {
  const tagsPerNode = [];
  let i = 0;
  for (let n = 0; n < count; n++) {
    const tags = {};
    while (i < keysVals.length && keysVals[i] !== 0) {
      const k = stringtable[keysVals[i]];
      const v = stringtable[keysVals[i + 1]];
      tags[k] = v;
      i += 2;
    }
    i++; // skip the 0 delimiter
    tagsPerNode.push(tags);
  }
  return tagsPerNode;
}

function readDenseNodes(buf, stringtable, granularity, latOffset, lonOffset) {
  const pbf = new Pbf(buf);
  const raw = { id: [], lat: [], lon: [], keysVals: [] };
  pbf.readFields((tag, r, pbf) => {
    if (tag === 1) r.id = pbf.readPackedSVarint();
    else if (tag === 8) r.lat = pbf.readPackedSVarint();
    else if (tag === 9) r.lon = pbf.readPackedSVarint();
    else if (tag === 10) r.keysVals = pbf.readPackedVarint();
  }, raw);
  const n = raw.id.length;
  const tagsPerNode = splitDenseTags(raw.keysVals, stringtable, n);
  const nodes = new Array(n);
  let id = 0, lat = 0, lon = 0;
  for (let i = 0; i < n; i++) {
    id += raw.id[i];
    lat += raw.lat[i];
    lon += raw.lon[i];
    nodes[i] = {
      id,
      lat: 1e-9 * (latOffset + granularity * lat),
      lon: 1e-9 * (lonOffset + granularity * lon),
      tags: tagsPerNode[i],
    };
  }
  return nodes;
}

function readWay(buf, stringtable) {
  const pbf = new Pbf(buf);
  const raw = { id: 0, keys: [], vals: [], refs: [] };
  pbf.readFields((tag, r, pbf) => {
    if (tag === 1) r.id = pbf.readVarint();
    else if (tag === 2) r.keys = pbf.readPackedVarint();
    else if (tag === 3) r.vals = pbf.readPackedVarint();
    else if (tag === 8) r.refs = pbf.readPackedSVarint();
  }, raw);
  const tags = {};
  for (let i = 0; i < raw.keys.length; i++) tags[stringtable[raw.keys[i]]] = stringtable[raw.vals[i]];
  const refs = new Array(raw.refs.length);
  let ref = 0;
  for (let i = 0; i < raw.refs.length; i++) { ref += raw.refs[i]; refs[i] = ref; }
  return { id: raw.id, tags, refs };
}

// Member type enum per the OSM PBF spec's Relation.MemberType: 0=NODE, 1=WAY, 2=RELATION.
const MEMBER_TYPE_NAMES = ["node", "way", "relation"];

// 14 Dec -- relations were previously skipped entirely (see the removed comment on
// readPrimitiveGroup below): "this pipeline has no use for relations" was true until a user
// report (Durbanville Golf Club) traced back to this offline extractor never having been updated
// to match the live-fetch path's multipolygon/relation support (added to api/osm-holes.js back
// on 6 Nov, for a water hazard mapped as golf=water_hazard + type=multipolygon -- a RELATION, not
// a plain way). Added now so a bunker/hazard/green/fairway mapped as a multipolygon relation is no
// longer silently invisible to this pipeline the way it is to every course imported before this
// fix. Mirrors the PBF spec's Relation message: id(1), keys(2)/vals(3) (tags, same packed-varint
// stringtable-index shape as a way), roles_sid(8) (packed varint, string-table indices for each
// member's role), memids(9) (packed SIGNED varint, DELTA-encoded like a way's node refs), and
// types(10) (packed varint, one MemberType enum value per member, parallel to roles_sid/memids).
function readRelation(buf, stringtable) {
  const pbf = new Pbf(buf);
  const raw = { id: 0, keys: [], vals: [], rolesSid: [], memids: [], types: [] };
  pbf.readFields((tag, r, pbf) => {
    if (tag === 1) r.id = pbf.readVarint();
    else if (tag === 2) r.keys = pbf.readPackedVarint();
    else if (tag === 3) r.vals = pbf.readPackedVarint();
    else if (tag === 8) r.rolesSid = pbf.readPackedVarint();
    else if (tag === 9) r.memids = pbf.readPackedSVarint();
    else if (tag === 10) r.types = pbf.readPackedVarint();
  }, raw);
  const tags = {};
  for (let i = 0; i < raw.keys.length; i++) tags[stringtable[raw.keys[i]]] = stringtable[raw.vals[i]];
  const members = new Array(raw.memids.length);
  let memid = 0;
  for (let i = 0; i < raw.memids.length; i++) {
    memid += raw.memids[i]; // delta-encoded, same convention as a way's node refs
    members[i] = {
      type: MEMBER_TYPE_NAMES[raw.types[i]] || "node",
      ref: memid,
      role: stringtable[raw.rolesSid[i]] || "",
    };
  }
  return { id: raw.id, tags, members };
}

function readPrimitiveGroup(buf, stringtable, granularity, latOffset, lonOffset, onNode, onWay, onRelation) {
  const pbf = new Pbf(buf);
  pbf.readFields((tag, _ctx, pbf) => {
    if (tag === 2) { // dense nodes
      for (const n of readDenseNodes(pbf.readBytes(), stringtable, granularity, latOffset, lonOffset)) onNode(n);
    } else if (tag === 3) { // way
      onWay(readWay(pbf.readBytes(), stringtable));
    } else if (tag === 4 && onRelation) { // relation
      onRelation(readRelation(pbf.readBytes(), stringtable));
    }
    // tag 1 (plain Node) is intentionally unhandled/skipped -- real extracts use DenseNodes
    // exclusively for nodes. Relations are now read when a caller passes onRelation (see above).
  }, null);
}

function readPrimitiveBlock(buf, onNode, onWay, onRelation) {
  const pbf = new Pbf(buf);
  const ctx = { stringtable: [], granularity: 100, latOffset: 0, lonOffset: 0, groups: [] };
  pbf.readFields((tag, ctx, pbf) => {
    if (tag === 1) ctx.stringtable = readStringTable(pbf.readBytes());
    else if (tag === 2) ctx.groups.push(pbf.readBytes());
    else if (tag === 17) ctx.granularity = pbf.readVarint();
    else if (tag === 19) ctx.latOffset = pbf.readVarint();
    else if (tag === 20) ctx.lonOffset = pbf.readVarint();
  }, ctx);
  for (const g of ctx.groups) readPrimitiveGroup(g, ctx.stringtable, ctx.granularity, ctx.latOffset, ctx.lonOffset, onNode, onWay, onRelation);
}

/* Streams an .osm.pbf file from disk, calling onNode(n) for every dense node, onWay(w) for every
   way, and (only when a caller actually passes one -- most passes in extract.mjs don't need
   relations and skip the extra decode work by simply omitting the argument) onRelation(r) for
   every relation encountered. filterBlock(type) lets a caller skip decoding a whole PrimitiveBlock
   cheaply (still reads+inflates the blob, since the file format gives no cheaper way to know
   what's inside, but skips the per-node/per-way/per-relation decode) -- used for the multi-pass
   node-location resolution below. */
async function readOsmPbf(filePath, onNode, onWay, onRelation) {
  const stream = createReadStream(filePath, { highWaterMark: 1 << 20 });
  let leftover = Buffer.alloc(0);
  for await (const chunk of stream) {
    leftover = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
    let offset = 0;
    while (true) {
      if (leftover.length - offset < 4) break;
      const headerLen = leftover.readUInt32BE(offset);
      if (leftover.length - offset < 4 + headerLen) break;
      const header = readBlobHeader(leftover.subarray(offset + 4, offset + 4 + headerLen));
      const blobStart = offset + 4 + headerLen;
      if (leftover.length - blobStart < header.datasize) break; // need more data buffered
      const blobBuf = leftover.subarray(blobStart, blobStart + header.datasize);
      offset = blobStart + header.datasize;
      if (header.type === "OSMData") {
        const data = readBlob(blobBuf);
        readPrimitiveBlock(data, onNode, onWay, onRelation);
      }
      // "OSMHeader" blocks (always the first block) are skipped -- nothing in them is needed.
    }
    leftover = leftover.subarray(offset);
  }
}

export { readOsmPbf };
