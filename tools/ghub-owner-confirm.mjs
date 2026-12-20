// Mount only on the protected owner origin. The host retains the pending record.
async function authenticate(options) {
  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
  return (await navigator.credentials.get({ publicKey })).toJSON();
}

export function showConfirmation(root, pending, getAssertion = authenticate) {
  const page = structuredClone(pending);
  const doc = root.ownerDocument;
  if (doc.location.origin !== page.origin) throw new Error('Unexpected owner origin');
  const details = doc.createElement('pre');
  details.textContent = [
    'Receiver: ' + page.receiver, 'Authorization: ' + page.authorization,
    'Expires (Unix seconds): ' + page.expires, 'Action: ' + page.action,
    'Instruction:', page.instruction
  ].join('\n');
  const confirm = doc.createElement('button');
  const cancel = doc.createElement('button');
  confirm.type = cancel.type = 'button';
  confirm.textContent = 'Confirm with passkey';
  cancel.textContent = 'Cancel';
  root.replaceChildren(details, confirm, cancel);
  return new Promise(resolve => {
    const finish = result => {
      confirm.disabled = cancel.disabled = true;
      resolve(result);
    };
    cancel.onclick = () => finish(null);
    confirm.onclick = async () => {
      confirm.disabled = true;
      try { finish(await getAssertion(page.options)); }
      catch { finish(null); }
    };
  });
}
