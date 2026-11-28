"""Run with: pip install -r requirements_test.txt && pytest"""
from pathlib import Path

import pytest

pytest_plugins = "pytest_homeassistant_custom_component"

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture(autouse=True)
def auto_enable(enable_custom_integrations):
    # The test plugin ships its own custom_components package; put ours first.
    import custom_components

    custom_components.__path__.insert(0, str(ROOT / "custom_components"))
    yield
