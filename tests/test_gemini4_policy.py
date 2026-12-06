import unittest

import maestro_model_policy as P


class Gemini4Policy(unittest.TestCase):
    """Gemini 4 (novembro de 2026): cada modelo do Antigravity com o papel certo."""

    def tier(self, model):
        return P.profile({'engine': 'agy', 'model': model})['tier']

    def test_tiers(self):
        self.assertEqual(self.tier('gemini-4-neon-high'), 'advanced')
        self.assertEqual(self.tier('gemini-4-carbon-high'), 'advanced')
        self.assertEqual(self.tier('gemini-pro-orchestrator-argon'), 'advanced')
        self.assertEqual(self.tier('gemini-4-hydrogen-medium'), 'standard')
        self.assertEqual(self.tier('gemini-3.8-flash-high'), 'economy')

    def test_routing_table_names_gemini(self):
        for m in ('gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen'):
            self.assertIn(m, P.ROUTING_TABLE)


if __name__ == '__main__':
    unittest.main()
