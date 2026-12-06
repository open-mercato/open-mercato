import smtplib, sys
from email.message import EmailMessage
m = EmailMessage(); m['From'] = 'Alice Sender <alice.sender@qa.local>'; m['To'] = sys.argv[2] if len(sys.argv) > 2 else 'b-inbox@qa.local'
m['Subject'] = sys.argv[1]; m['Message-ID'] = '<%s@qa.local>' % sys.argv[1]; m.set_content('body ' + sys.argv[1])
with smtplib.SMTP('127.0.0.1', 53041) as s: s.send_message(m)
print('sent', sys.argv[1])
