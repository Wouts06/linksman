# Builds relation_fixture.osm.pbf, the small synthetic test fixture used by
# show_everything_relations_test.mjs (see that file's header comment for what this fixture
# contains and why). Run with: python3 build_fixture.py -- writes relation_fixture.osm.pbf next to
# this script, overwriting the committed copy (only needed if you want to change the fixture's
# scenario; the committed .osm.pbf is used as-is otherwise, no regeneration needed to just run the
# test).
import os
import osmium

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "relation_fixture.osm.pbf")

if os.path.exists(OUT):
    os.remove(OUT)  # osmium.SimpleWriter refuses to overwrite an existing file

writer = osmium.SimpleWriter(OUT)

def mknode(id_, lon, lat, tags=None):
    return osmium.osm.mutable.Node(id=id_, location=(lon, lat), tags=tags or {}, version=1)

def mkway(id_, nodes, tags=None):
    return osmium.osm.mutable.Way(id=id_, nodes=nodes, tags=tags or {}, version=1)

def mkrel(id_, members, tags=None):
    return osmium.osm.mutable.Relation(id=id_, members=members, tags=tags or {}, version=1)

nodes = {}
nid = [100]
def add_node(lon, lat, tags=None):
    i = nid[0]; nid[0] += 1
    nodes[i] = (lon, lat)
    writer.add_node(mknode(i, lon, lat, tags))
    return i

# --- course boundary ---
b1 = add_node(18.6590, -33.8310)
b2 = add_node(18.6640, -33.8310)
b3 = add_node(18.6640, -33.8290)
b4 = add_node(18.6590, -33.8290)

# --- hole 1: tee + green ---
t1 = add_node(18.6600, -33.8300, {"golf": "tee"})
g1 = add_node(18.6610, -33.8300, {"golf": "green"})

# --- hole 2: tee + green ---
t2 = add_node(18.6620, -33.8300, {"golf": "tee"})
g2 = add_node(18.6630, -33.8300, {"golf": "green"})

# --- bunker (plain way), near hole 1 ---
bk1 = add_node(18.6603, -33.8303)
bk2 = add_node(18.6606, -33.8303)
bk3 = add_node(18.6606, -33.8306)

# --- fairway (plain way), covering hole 1's corridor ---
f1 = add_node(18.6598, -33.8305)
f2 = add_node(18.6615, -33.8305)
f3 = add_node(18.6615, -33.8295)
f4 = add_node(18.6598, -33.8295)

# --- water hazard, mapped as a RELATION (multipolygon) -- the real-world case this round's fix
#     targets -- sitting almost exactly on the boundary between hole 1's green and hole 2's tee,
#     so the OLD single-winner "nearest hole" attribution would have given it to only one hole.
wh1 = add_node(18.6613, -33.8301)
wh2 = add_node(18.6617, -33.8301)
wh3 = add_node(18.6617, -33.8299)
wh4 = add_node(18.6613, -33.8299)

writer.add_way(mkway(200, [b1, b2, b3, b4, b1], {"leisure": "golf_course", "name": "Test Golf Club"}))
writer.add_way(mkway(201, [t1, g1], {"golf": "hole", "ref": "1", "par": "4", "handicap": "7"}))
writer.add_way(mkway(202, [t2, g2], {"golf": "hole", "ref": "2", "par": "3", "handicap": "15"}))
writer.add_way(mkway(203, [bk1, bk2, bk3, bk1], {"golf": "bunker"}))
writer.add_way(mkway(204, [f1, f2, f3, f4, f1], {"golf": "fairway"}))
# The water hazard's own ring -- deliberately NOT tagged golf=water_hazard itself (realistic: a
# multipolygon's member way is normally untagged; the relation above carries the real tags).
writer.add_way(mkway(205, [wh1, wh2, wh3, wh4, wh1], {}))

writer.add_relation(mkrel(300, [("w", 205, "outer")], {"golf": "water_hazard", "natural": "water", "type": "multipolygon"}))

writer.close()
print("wrote", OUT)

# To regenerate relation_fixture.osm.pbf (used by show_everything_relations_test.mjs):
#   pip install osmium --break-system-packages   (one-time; pyosmium, not the C++ CLI tool)
#   python3 build_fixture.py
