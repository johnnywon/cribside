"""Sound + Light transport from wealthystudent/ha-nanit (MIT, see LICENSE).

Source commit 989b9cf. Local changes: send_control_command returns True when
the speaker acknowledged the command and False when it did not answer in time,
and raises when protobuf is missing.
"""
