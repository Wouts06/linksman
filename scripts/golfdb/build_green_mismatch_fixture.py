# Builds green_mismatch_fixture.osm.pbf -- a small synthetic test fixture reproducing the real
# Stellenbosch Golf Club / De Zalze bug reported 21 Dec: hole 12's own golf=hole way gives a
# sensible, nearby tee-to-green pair, but a SEPARATE golf=green feature (no ref tag, so it can only
# be matched by proximity) sitting ~930m away was overwriting the hole's correct green location.
# Scratch helper, testbuild-only -- not part of the delivered app.
import os
import osmium

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "green_mismatch_fixture.osm.pbf")
if os.path.exists(OUT):
    os.remove(OUT)

writer = osmium.SimpleWriter(OUT)

def mknode(id_, lon, lat, tags=None):
    return osmium.osm.mutable.Node(id=id_, location=(lon, lat), tags=tags or {}, version=1)

def mkway(id_, nodes, tags=None):
    return osmium.osm.mutable.Way(id=id_, nodes=nodes, tags=tags or {}, version=1)

nid = [100]
def add_node(lon, lat, tags=None):
    i = nid[0]; nid[0] += 1
    writer.add_node(mknode(i, lon, lat, tags))
    return i

# --- course boundary ---
b1 = add_node(18.6560, -33.8420)
b2 = add_node(18.6660, -33.8420)
b3 = add_node(18.6660, -33.8280)
b4 = add_node(18.6560, -33.8280)

# --- hole 12: tee + its own golf=hole line endpoint (~130m apart, a normal short-ish hole) ---
tee12 = add_node(18.6600, -33.8300, {"golf": "tee"})
lineEnd12 = add_node(18.6614, -33.8300)  # the hole way's own second vertex (its "green" endpoint)

# --- correct green, mapped as its own golf=green feature close to the hole way's endpoint,
#     no ref tag (realistic -- most mapped greens aren't ref-tagged), single node ---
greenNear = add_node(18.66145, -33.83002, {"golf": "green"})

# --- the "De Zalze" case: a genuinely different green ~930m away, ALSO no ref tag, but mapped as a
#     small polygon (4 vertices) so it wins the old "prefer the larger polygon" tie-break even
#     though it's the wrong one -- this is what actually happened in the real report. ---
gf1 = add_node(18.6612, -33.8384, {"golf": "green"})
gf2 = add_node(18.6618, -33.8384)
gf3 = add_node(18.6618, -33.8389)
gf4 = add_node(18.6612, -33.8389)

writer.add_way(mkway(200, [b1, b2, b3, b4, b1], {"leisure": "golf_course", "name": "Test Links"}))
writer.add_way(mkway(201, [tee12, lineEnd12], {"golf": "hole", "ref": "12", "par": "5", "handicap": "18"}))
writer.add_way(mkway(202, [gf1, gf2, gf3, gf4, gf1], {"golf": "green"}))

writer.close()
print("wrote", OUT)
