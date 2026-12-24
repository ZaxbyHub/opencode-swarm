# Phase close validates large receipt journals within the receipt store budget (#4270)

Phase close now validates the receipt journal and archive separately from the
static evidence budget. It keeps the same evidence identity across equivalent
compaction and checks for receipt changes under the receipt lock during the
plan write. Damaged or missing committed archive data gets a recovery message.
