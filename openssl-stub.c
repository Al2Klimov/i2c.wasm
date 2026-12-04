/* SPDX-License-Identifier: AGPL-3.0-or-later */

/* A stand-in for libcrypto/libssl, which `icinga2 console` never actually uses:
 * nothing reachable from a local console session calls into OpenSSL
 * (InitializeOpenSSL()/MakeAsioSslContext() are only reached via --connect and
 * the `pki` CLI commands). The real headers still have to be there for the
 * build, and the symbols still have to resolve at link time -- but they can
 * resolve to nothing, because -sERROR_ON_UNDEFINED_SYMBOLS=0 turns a call to a
 * missing symbol into a runtime trap instead of a link error.
 *
 * The one exception is below: the version banner prints
 * GetOpenSSLVersion() on *every* startup, whatever the subcommand, so that one
 * genuinely has to return something. */

const char *OpenSSL_version(int type)
{
	(void) type;
	return "none (stubbed out for WebAssembly)";
}

const char *SSLeay_version(int type)
{
	return OpenSSL_version(type);
}
