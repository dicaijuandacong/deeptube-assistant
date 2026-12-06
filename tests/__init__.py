"""Structural pycache guard for the Python test suites.

``python -m unittest tests.test_xxx`` imports this package before any test
module, so flipping ``sys.dont_write_bytecode`` here ensures that running the
tests WITHOUT ``PYTHONPYCACHEPREFIX`` can still never create ``__pycache__``
inside ``DeepTubeAssistant/`` (the project constraint). The documented
command keeps bytecode in the external cache instead:

    PYTHONPYCACHEPREFIX=<temporary-directory>/DeepTubePycache \
        python -m unittest tests.test_asr_audio -v
"""
import sys

sys.dont_write_bytecode = True
