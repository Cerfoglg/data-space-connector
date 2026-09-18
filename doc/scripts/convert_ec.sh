#!/usr/bin/env bash
# Convert a DER-encoded P-256 ECDSA signature (stdin) to the 64-byte JWS ES256
# raw R||S format (stdout). This helper intentionally supports ES256 only.

convert_ec() {
  local input r s
  if ! input=$(openssl asn1parse -inform der 2>/dev/null); then
    echo "Could not parse the DER-encoded ECDSA signature." >&2
    return 1
  fi
  r=$(echo "$input" | head -2 | tail -1 | cut -d':' -f4)
  s=$(echo "$input" | head -3 | tail -1 | cut -d':' -f4)

  # ASN.1 INTEGERs may include a leading sign byte or omit leading zero bytes.
  # JWS ES256 requires two fixed-width unsigned 32-byte integers.
  while [ "${#r}" -gt 64 ] && [ "${r#00}" != "$r" ]; do r=${r#00}; done
  while [ "${#s}" -gt 64 ] && [ "${s#00}" != "$s" ]; do s=${s#00}; done
  if [ -z "$r" ] || [ -z "$s" ] || [ "${#r}" -gt 64 ] || [ "${#s}" -gt 64 ]; then
    echo "Could not convert ECDSA signature to fixed-width JWS form." >&2
    return 1
  fi
  r=$(printf '%064s' "$r" | tr ' ' '0')
  s=$(printf '%064s' "$s" | tr ' ' '0')
  echo -n "$r" | xxd -r -p
  echo -n "$s" | xxd -r -p
}
