"""Author Bordeaux's command-references VI Scripting helper using a local native authoring toolkit.

Developer-only: --native-tools points to the directory containing lvscript.py/lvbuild.py.
The saved helper creates a new VI holding one Static VI Reference per command wrapper and
saves it to a caller-owned temporary path. It never runs a wrapper or command VI.
Build and verify with LabVIEW 2025 25.3.3f3 before shipping CreateCommandReferences.vi;
Bordeaux skips command references until that artifact exists.
"""
import argparse
import json
import os
import sys
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--native-tools', type=Path, required=True)
parser.add_argument('--output', type=Path, default=Path(__file__).resolve().parents[1] / 'resources/labview-inspection/CreateCommandReferences.vi')
args = parser.parse_args()
os.environ.setdefault('LABVIEW_WORKER_NAMESPACE', 'bordeaux-references-authoring')
sys.path.insert(0, str(args.native_tools.resolve()))
from lvscript import Session
from lvbuild import VIBuilder, Node

s = Session()
output = args.output.resolve()
output.parent.mkdir(parents=True, exist_ok=True)
if output.exists():
    raise RuntimeError('Choose a fresh output path; existing helper artifacts are preserved.')
b = VIBuilder(s, output)


def member(builder, kind, cls, name, reference=None, error=None, write=False):
    where = builder._xy()
    before = set(s.prop_get('Diagram', 'Nodes[]', builder.diagram))
    s._member_node(builder.diagram, kind, cls, name, write, where, builder.path)
    added = set(s.prop_get('Diagram', 'Nodes[]', builder.diagram)) - before
    node, = [ref for ref in added if s.prop_get('GObject', 'Class Name', ref) == ('Invoke' if kind == 'method' else 'Property')]
    result = Node(node, builder._terminals(node))
    if reference is not None:
        builder.wire(reference, result['reference'])
    if error is not None:
        builder.wire(error, result['error in (no error)'])
    return result


def port(builder, terminal, label):
    made = s.method('Terminal', 'Create Indicator', terminal)
    ref = next(value for value in made.values() if isinstance(value, int) and value)
    cls = s.prop_get('GObject', 'Class Name', ref)
    control = s.prop_get('ControlTerminal', 'Control', ref) if cls.endswith('Terminal') else ref
    s.prop_set('Text', 'Text', s.prop_get('Control', 'Label', control), label)
    builder.wire(terminal, s.prop_get('Control', 'Terminal', control))


def string_control(label, y):
    ref = s.new_object(b.panel, 'String Control (modern)', (20, y))
    s.prop_set('Text', 'Text', s.prop_get('Control', 'Label', ref), label)
    return s.prop_get('Control', 'Terminal', ref)


wrapper_paths = b.control('wrapper paths', 'str[]')
destination = string_control('references path', 120)
destination_path = b.node('String To Path', string=destination)
fresh = b.node('New VI')
b.wire(b.const(1), fresh['vi type (standard vi)'])
diagram = member(b, 'property', 'VI', 'Diagram', fresh['vi refnum'], fresh['error out'])
spec = s.new_object(b.diagram, 'Class Specifier Constant', b._xy())
types = s.prop_get('ClassSpecifierConstant', 'AllTypes[]', spec)
# NEEDS NATIVE CHECK: the class row name for Static VI Reference nodes in LabVIEW 2025.
static_names = {'StaticVIRef', 'Static VI Reference', 'StaticVIReference'}
matches = [row[0] for row in types if row[2] in static_names]
if len(matches) != 1:
    raise RuntimeError('Static VI Reference class not found; available: ' + ', '.join(sorted({str(row[2]) for row in types})))
s.method('ClassSpecifierConstant', 'SetType', spec, **{'ID String': matches[0]})
count = b.node('Array Size', array=wrapper_paths)
loop = b.for_loop(count['size(s)'], location=(700, 100), size=(700, 400))
body = loop.body
wrapper = body.node('Index Array', array=loop.outer(wrapper_paths), index=loop.i)
wrapper_path = body.node('String To Path', string=wrapper['element'])
reference = body.node('New VI Object')
body.wire(loop.outer(s.prop_get('Constant', 'Terminal', spec)), reference['vi object class'])
body.wire(loop.outer(diagram['Diagram']), reference['owner refnum'])
body.wire(loop.outer(diagram['error out']), reference['error in (no error)'])
# NEEDS NATIVE CHECK: New VI Object's path input binds a Static VI Reference to this VI, as it does for SubVI nodes.
body.wire(wrapper_path['path'], reference['path'])
made = s.method('Terminal', 'Create Constant', reference['position/next to'])
position = next(value for value in made.values() if isinstance(value, int) and value)
body.wire(s.prop_get('Constant', 'Terminal', position), reference['position/next to'])
close_node = body.node('Close Reference')
body.wire(reference['object refnum'], close_node['reference'])
body.wire(reference['error out'], close_node['error in (no error)'])
error_array = loop.indexed(close_node['error out'])
port(b, error_array, 'reference errors')
first_error = b.node('Index Array', array=error_array)
saved = member(b, 'method', 'VI', 'Save Instrument', fresh['vi refnum'], first_error['element'])
b.wire(destination_path['path'], saved['Path to saved file[0]'])
close = b.node('Close Reference')
b.wire(fresh['vi refnum'], close['reference'])
b.wire(saved['error out'], close['error in (no error)'])
port(b, close['error out'], 'error out')
b.describe('Creates a VI holding one Static VI Reference per command wrapper so builds include them. Never executes a wrapper or command.')
ok, errors = b.finish()
print(json.dumps({'path': str(output), 'executable': ok, 'errors': errors}, default=str))
if not ok:
    raise RuntimeError('Generated references helper is broken; inspect its reported errors.')
