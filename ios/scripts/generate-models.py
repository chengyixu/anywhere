#!/usr/bin/env python3
"""Generate Swift Codable wire models from canonical JSON Schema; no schema copy."""
import argparse
import json
import pathlib
import re

KEYWORDS = {'class', 'struct', 'enum', 'protocol', 'extension', 'import', 'let', 'var', 'func', 'return', 'switch', 'case', 'default', 'nil', 'self', 'Self', 'Type', 'in', 'is', 'as', 'try', 'throw', 'throws', 'catch', 'defer', 'where', 'repeat', 'associatedtype', 'operator', 'static', 'public', 'private', 'internal', 'fileprivate', 'open', 'init', 'deinit', 'subscript', 'break', 'continue', 'fallthrough', 'for', 'while', 'if', 'else', 'do', 'true', 'false'}

def identifier(value):
    if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', value):
        raise ValueError(f'Unsupported Swift identifier: {value}')
    return f'`{value}`' if value in KEYWORDS else value

def signature(schema):
    return json.dumps({k: v for k, v in schema.items() if k not in ('$schema', 'description', 'title', 'default')}, sort_keys=True)

def generate(schemas):
    schemas = schemas.get('components', {}).get('schemas', schemas.get('schemas', schemas))
    if not isinstance(schemas, dict) or not schemas:
        raise ValueError('Expected a nonempty schema-name to JSON Schema map')
    named_objects = {signature(schema): name for name, schema in schemas.items() if schema.get('type') == 'object' and 'properties' in schema}
    definitions = {}
    building = set()

    def swift_type(schema, hint, root=False):
        if schema is True or schema == {}:
            return 'JSONValue'
        if not isinstance(schema, dict):
            raise ValueError(f'Unsupported schema at {hint}')
        if '$ref' in schema:
            name = schema['$ref'].split('/')[-1]
            if name not in schemas:
                raise ValueError(f'Unresolved schema reference: {schema["$ref"]}')
            return identifier(name)
        alternatives = schema.get('anyOf', schema.get('oneOf'))
        if alternatives:
            concrete = [s for s in alternatives if s.get('type') != 'null']
            if len(concrete) == 1 and len(concrete) != len(alternatives):
                return swift_type(concrete[0], hint) + '?'
            return 'JSONValue'
        kind = schema.get('type')
        if isinstance(kind, list):
            concrete = [s for s in kind if s != 'null']
            if len(concrete) == 1:
                return swift_type({**schema, 'type': concrete[0]}, hint) + ('?' if 'null' in kind else '')
            return 'JSONValue'
        if kind == 'string':
            return 'String'
        if kind == 'boolean':
            return 'Bool'
        if kind == 'integer':
            return 'Int'
        if kind == 'number':
            return 'Double'
        if kind == 'array':
            return '[' + swift_type(schema.get('items', {}), hint + 'Item') + ']'
        if kind == 'null':
            return 'JSONValue'
        if kind == 'object':
            if 'properties' not in schema:
                extra = schema.get('additionalProperties', {})
                return '[String: ' + swift_type(extra if isinstance(extra, dict) else {}, hint + 'Value') + ']'
            name = hint if root else named_objects.get(signature(schema), hint)
            identifier(name)
            if name not in definitions and name not in building:
                building.add(name)
                fields = []
                required = set(schema.get('required', []))
                for key, value in schema['properties'].items():
                    prop = identifier(key)
                    typ = swift_type(value, name + key[0].upper() + key[1:])
                    if key not in required and not typ.endswith('?'):
                        typ += '?'
                    fields.append((prop, typ))
                members = '\n'.join(f'    public var {key}: {typ}' for key, typ in fields)
                params = ', '.join(f'{key}: {typ}' + (' = nil' if typ.endswith('?') else '') for key, typ in fields)
                assign = '\n'.join(f'        self.{key} = {key}' for key, _ in fields)
                definitions[name] = f'public struct {name}: Codable, Sendable, Equatable {{\n{members}\n\n    public init({params}) {{\n{assign}\n    }}\n}}'
                building.remove(name)
            return name
        if kind is None:
            return 'JSONValue'
        raise ValueError(f'Unsupported schema type {kind} at {hint}')

    for name, schema in schemas.items():
        typ = swift_type(schema, name, root=True)
        if name not in definitions:
            definitions[name] = f'public typealias {identifier(name)} = {typ}'
    capabilities = []
    mime_types = schemas.get('AttachmentInput', {}).get('properties', {}).get('mimeType', {}).get('enum')
    if mime_types:
        capabilities.append('extension AttachmentInput {\n    public static let allowedMIMETypes: [String] = ' + json.dumps(mime_types, ensure_ascii=False) + '\n}')
    attachment_limit = schemas.get('RunInput', {}).get('properties', {}).get('attachmentIds', {}).get('maxItems')
    if attachment_limit is not None:
        capabilities.append(f'extension RunInput {{\n    public static let attachmentLimit: Int = {attachment_limit}\n}}')
    return '// Generated from contracts/schemas.json. Do not edit.\nimport Foundation\n\n' + '\n\n'.join([definitions[name] for name in sorted(definitions)] + capabilities) + '\n'

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--schema', type=pathlib.Path, required=True)
    parser.add_argument('--output', type=pathlib.Path, required=True)
    parser.add_argument('--fixtures', type=pathlib.Path)
    parser.add_argument('--fixture-output', type=pathlib.Path)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    source = generate(json.loads(args.schema.read_text()))
    if args.check:
        if not args.output.exists() or args.output.read_text() != source:
            parser.error('Generated Swift models are stale. Regenerate from canonical contracts.')
    else:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(source)
    if args.fixtures:
        if not args.fixture_output:
            parser.error('--fixtures requires --fixture-output')
        data = args.fixtures.read_bytes()
        if args.check:
            if not args.fixture_output.exists() or args.fixture_output.read_bytes() != data:
                parser.error('Swift contract fixtures are stale.')
        else:
            args.fixture_output.parent.mkdir(parents=True, exist_ok=True)
            args.fixture_output.write_bytes(data)

if __name__ == '__main__':
    main()
