# Usage: python3 imapcheck.py <mailbox> — lists subjects in a GreenMail INBOX (auth disabled, any password)
import imaplib, sys, email
m = imaplib.IMAP4('127.0.0.1', 53171); m.login(sys.argv[1], 'x'); m.select('INBOX')
_, ids = m.search(None, 'ALL'); out = []
for i in ids[0].split():
    _, d = m.fetch(i, '(BODY.PEEK[HEADER.FIELDS (SUBJECT FROM DATE)])'); h = email.message_from_bytes(d[0][1])
    out.append(f"{h['Subject']} | from={h['From']} | {h['Date']}")
print(f"   GreenMail {sys.argv[1]} INBOX: {len(out)} msgs"); [print('     ' + o) for o in out]
m.logout()
