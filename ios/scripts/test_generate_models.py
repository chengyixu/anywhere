import importlib.util
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent

class GeneratorTests(unittest.TestCase):
    def generate(self, schemas):
        path = ROOT / 'generate-models.py'
        self.assertTrue(path.exists(), 'JSON Schema Swift generator must exist')
        spec = importlib.util.spec_from_file_location('models_generator', path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module.generate(schemas)

    def test_optional_dynamic_and_shared_object_contracts(self):
        result = self.generate({
            'Resource': {'type': 'object', 'properties': {'id': {'type': 'string'}, 'config': {'type': 'object', 'additionalProperties': {}}, 'parentId': {'type': 'string'}}, 'required': ['id', 'config']},
            'SearchHit': {'type': 'object', 'properties': {'item': {'$ref': '#/Resource'}, 'score': {'type': 'number'}}, 'required': ['item', 'score']},
            'SearchResult': {'type': 'object', 'properties': {'hits': {'type': 'array', 'items': {'$ref': '#/SearchHit'}}}, 'required': ['hits']}
        })
        self.assertIn('public var config: [String: JSONValue]', result)
        self.assertIn('public var parentId: String?', result)
        self.assertIn('public var item: Resource', result)
        self.assertIn('public var hits: [SearchHit]', result)
        self.assertIn('parentId: String? = nil', result)

    def test_inline_canonical_objects_reuse_named_models(self):
        resource = {'type': 'object', 'properties': {'id': {'type': 'string'}}, 'required': ['id']}
        result = self.generate({'Resource': resource, 'Envelope': {'type': 'object', 'properties': {'resource': resource}, 'required': ['resource']}})
        self.assertIn('public var resource: Resource', result)

    def test_null_union_remains_optional(self):
        result = self.generate({'Maybe': {'type': 'object', 'properties': {'value': {'anyOf': [{'type': 'string'}, {'type': 'null'}]}}, 'required': ['value']}})
        self.assertIn('public var value: String?', result)

    def test_attachment_picker_and_run_limits_derive_from_canonical_schema(self):
        schemas = {
            'AttachmentInput': {'type': 'object', 'properties': {'mimeType': {'type': 'string', 'enum': ['text/plain', 'image/png']}}, 'required': ['mimeType']},
            'RunInput': {'type': 'object', 'properties': {'attachmentIds': {'type': 'array', 'items': {'type': 'string'}, 'maxItems': 3}}}
        }
        result = self.generate(schemas)
        self.assertIn('public static let allowedMIMETypes: [String] = ["text/plain", "image/png"]', result)
        self.assertIn('public static let attachmentLimit: Int = 3', result)
        schemas['AttachmentInput']['properties']['mimeType']['enum'] = ['application/pdf']
        schemas['RunInput']['properties']['attachmentIds']['maxItems'] = 5
        changed = self.generate(schemas)
        self.assertIn('public static let allowedMIMETypes: [String] = ["application/pdf"]', changed)
        self.assertIn('public static let attachmentLimit: Int = 5', changed)

    def test_unsupported_ref_is_an_explicit_error(self):
        with self.assertRaisesRegex(ValueError, 'Unresolved'):
            self.generate({'Broken': {'$ref': '#/Unknown'}})

if __name__ == '__main__':
    unittest.main()
