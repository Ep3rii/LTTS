"""Exceções do LTTS. A API mapeia cada uma para um status HTTP."""


class LttsError(Exception):
    """Base de todas as exceções do projeto."""


class ModelsMissingError(LttsError):
    """Modelos locais (EasyOCR/Piper) não encontrados. Rode `install.bat` ou
    `python scripts/setup_models.py`. -> HTTP 503"""


class InvalidImageError(LttsError, ValueError):
    """Bytes não decodificáveis como imagem. -> HTTP 400"""


class InvalidPdfError(LttsError, ValueError):
    """Bytes não decodificáveis como PDF (ou PDF protegido). -> HTTP 400"""


class VoiceNotFoundError(LttsError, LookupError):
    """ID de voz desconhecido. -> HTTP 404"""
