"""Self-signed TLS certificate generation for copyparty's HTTPS listener.

The official copyparty.exe cannot generate its own certificates (it expects an
external cfssl binary), so the panel creates and maintains a certificate with
cryptography before starting the service with HTTPS enabled.
"""
from __future__ import annotations

import datetime as dt
import ipaddress
import logging
import os
import socket
import tempfile
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

LOG = logging.getLogger(__name__)
CERT_NAME = "server.crt"
KEY_NAME = "server.key"


def _required_names(bind_ips: str | list[str] | tuple[str, ...]) -> tuple[set[str], set[str]]:
    ips: set[str] = {"127.0.0.1"}
    if isinstance(bind_ips, str):
        bind_ips = [bind_ips]
    for ip in bind_ips:
        try:
            ips.add(str(ipaddress.ip_address(ip)))
        except ValueError:
            pass
    dns = {"localhost"}
    try:
        host = socket.gethostname().strip()
        if host:
            try:
                ascii_host = host.encode("idna").decode("ascii").lower()
                dns.add(ascii_host)
                dns.add(ascii_host + ".local")
            except Exception:
                pass
    except Exception:
        pass
    return ips, dns


def _cert_is_usable(cert_path: Path, key_path: Path, ips: set[str], dns: set[str]) -> bool:
    if not cert_path.is_file() or not key_path.is_file():
        return False
    try:
        cert = x509.load_pem_x509_certificate(cert_path.read_bytes())
        now = dt.datetime.now(dt.timezone.utc)
        if cert.not_valid_after_utc < now + dt.timedelta(days=30):
            return False
        san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
        have_ips = {str(x) for x in san.get_values_for_type(x509.IPAddress)}
        have_dns = {str(x).lower() for x in san.get_values_for_type(x509.DNSName)}
        if not ips.issubset(have_ips):
            return False
        if "localhost" not in have_dns:
            return False
        if not dns.issubset(have_dns):
            return False
        return True
    except Exception:
        return False


def _write_atomic(path: Path, data: bytes) -> None:
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def ensure_cert(cert_dir: Path, bind_ips: str | list[str] | tuple[str, ...]) -> tuple[str, str]:
    """Create or refresh the self-signed certificate (SAN covers every bind IP); returns (cert_path, key_path)."""
    cert_dir.mkdir(parents=True, exist_ok=True)
    cert_path = cert_dir / CERT_NAME
    key_path = cert_dir / KEY_NAME
    req_ips, req_dns = _required_names(bind_ips)
    if _cert_is_usable(cert_path, key_path, req_ips, req_dns):
        return str(cert_path), str(key_path)

    label = bind_ips if isinstance(bind_ips, str) else ", ".join(bind_ips)
    LOG.info("generating self-signed certificate for %s (%s)", label, sorted(req_ips))
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = x509.Name(
        [
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "CopyParty Panel"),
            x509.NameAttribute(NameOID.COMMON_NAME, "CopyParty Panel"),
        ]
    )
    now = dt.datetime.now(dt.timezone.utc)
    san_entries: list[x509.GeneralName] = [x509.DNSName(x) for x in sorted(req_dns)]
    san_entries += [x509.IPAddress(ipaddress.ip_address(x)) for x in sorted(req_ips)]
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(days=1))
        .not_valid_after(now + dt.timedelta(days=3650))
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=True,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .sign(key, hashes.SHA256())
    )
    cert_pem = cert.public_bytes(serialization.Encoding.PEM)
    key_pem = key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL, serialization.NoEncryption()
    )
    _write_atomic(cert_path, cert_pem)
    _write_atomic(key_path, key_pem)
    return str(cert_path), str(key_path)
