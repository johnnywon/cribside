"""Errors whose text is safe and useful to show to the person."""


class CribsideError(Exception):
    """Something the person can act on."""


class SignInNeeded(CribsideError):
    def __init__(self) -> None:
        super().__init__(
            "Not signed in to Nanit, or the session expired. "
            "Run `cribside login` in a terminal on the machine that runs this server."
        )
