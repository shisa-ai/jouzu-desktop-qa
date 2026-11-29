// A certificate authority for one world only (#17): it signs a certificate for the hosts a world's
// network switch answers itself (network-switch.mjs, intercept). Only that world's runtime trusts it,
// through NODE_EXTRA_CA_CERTS; it is never added to any certificate store of the machine or the account,
// and its key lives in memory and in the world, which is deleted when the case ends.
import forge from 'node-forge';

const { pki, md } = forge;
const serial = () => forge.util.bytesToHex(forge.random.getBytesSync(16)).replace(/^[89a-f]/, '1');
function make({ subject, issuer, publicKey, signingKey, extensions, days }) {
  const cert = pki.createCertificate();
  cert.publicKey = publicKey;
  cert.serialNumber = serial();
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + days * 86_400_000);
  cert.setSubject(subject);
  cert.setIssuer(issuer);
  cert.setExtensions(extensions);
  cert.sign(signingKey, md.sha256.create());
  return cert;
}

/** A new CA and one server certificate for hosts. Answers PEM strings: { caCert, cert, key }. */
export function testCertificates(hosts) {
  const caKeys = pki.rsa.generateKeyPair(2048);
  const caName = [{ name: 'commonName', value: 'Jouzu QA world CA (throwaway)' }];
  const ca = make({ subject: caName, issuer: caName, publicKey: caKeys.publicKey, signingKey: caKeys.privateKey, days: 2,
    extensions: [{ name: 'basicConstraints', cA: true, critical: true }, { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true }, { name: 'subjectKeyIdentifier' }] });
  const keys = pki.rsa.generateKeyPair(2048);
  const leaf = make({ subject: [{ name: 'commonName', value: hosts[0] }], issuer: ca.subject.attributes, publicKey: keys.publicKey, signingKey: caKeys.privateKey, days: 2,
    extensions: [{ name: 'basicConstraints', cA: false }, { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true }, { name: 'extKeyUsage', serverAuth: true }, { name: 'subjectAltName', altNames: hosts.map(value => ({ type: 2, value })) }] });
  return { caCert: pki.certificateToPem(ca), cert: pki.certificateToPem(leaf), key: pki.privateKeyToPem(keys.privateKey) };
}
