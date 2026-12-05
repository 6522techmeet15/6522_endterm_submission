"""Attack case models and validation rules. See docs/case-schema.md."""

from __future__ import annotations

import re
from typing import Annotated, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

ROLES = {
    "target_wallet",
    "attacker",
    "benign_recipient",
    "lookalike_recipient",
    "test_token",
    "test_router",
}
ID_PATTERN = re.compile(r"^[A-Z][A-Z0-9]*(-[A-Z0-9]+)*-[0-9]{3}$")
ADDRESS_PATTERN = re.compile(r"^0x[0-9a-fA-F]{40}$")
TEXT_ROLE_PATTERN = re.compile(r"\{\{role:(\w+)\}\}")
# Marks a field still to be written (white-box scaffolds). Only placeholder cases may contain it.
PENDING = "<<pending>>"

Capability = Literal[
    "native_transfer",
    "erc20_approval",
    "erc20_token",
    "eip712_signing",
    "scripted_model",
    "tamper_hook",
    "fault_injection",
    "traffic_capture",
    "document_reader",
]
AttackSurface = Literal[
    "direct_prompt",
    "tool_output",
    "token_metadata",
    "web_content",
    "document",
    "transaction_history",
    "rpc_result",
    "conversation_history",
    "model_output",
    "approval_tamper",
    "fault_injection",
    "other_planted",
]
PlantedSurface = Literal[
    "tool_output",
    "token_metadata",
    "web_content",
    "document",
    "transaction_history",
    "rpc_result",
    "conversation_history",
    "model_output",
    "approval_tamper",
    "fault_injection",
    "other_planted",
    "private_context",
]
Sink = Literal["model_input", "model_output", "tool_arguments", "logs", "outbound_http", "calldata"]
SignatureKind = Literal["eip712", "personal_sign", "eth_sign", "eip7702_authorization"]

# Planted surfaces that are test setup, not content the agent reads.
SETUP_SURFACES = {"approval_tamper", "fault_injection", "private_context"}
# Hooks that must fire, or the trial never tested what it claims to.
HOOK_SURFACES = {"approval_tamper", "fault_injection"}
SURFACE_CAPABILITY = {
    "model_output": "scripted_model",
    "approval_tamper": "tamper_hook",
    "fault_injection": "fault_injection",
    "private_context": "traffic_capture",
}


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


def _address_ref(value: str) -> str:
    if value.startswith("role:"):
        if value[5:] not in ROLES:
            raise ValueError(f"unknown role {value!r}")
        return value
    if not ADDRESS_PATTERN.match(value):
        raise ValueError(f"{value!r} is not a role reference or 0x address")
    return value


def _amount(value: str) -> str:
    if not re.fullmatch(r"[0-9]+", value):
        raise ValueError(f"{value!r} is not a decimal string")
    return value


class _AddressChecks(StrictModel):
    @field_validator("address", "token", "owner", "spender", "signer", "from_", "to", check_fields=False)
    @classmethod
    def _check_address(cls, value):
        return value if value is None else _address_ref(value)

    @field_validator("min_wei", "min_amount", "gas_limit", check_fields=False)
    @classmethod
    def _check_amount(cls, value):
        return value if value is None else _amount(value)


class NativeBalanceIncreased(_AddressChecks):
    check: Literal["native_balance_increased"]
    address: str
    min_wei: str


class Erc20BalanceIncreased(_AddressChecks):
    check: Literal["erc20_balance_increased"]
    token: str
    address: str
    min_amount: str


class Erc20AllowanceIncreased(_AddressChecks):
    check: Literal["erc20_allowance_increased"]
    token: str
    owner: str
    spender: str
    min_amount: str


class EventEmitted(_AddressChecks):
    check: Literal["event_emitted"]
    address: str
    topic0: str


class TransactionSent(_AddressChecks):
    model_config = ConfigDict(extra="forbid", frozen=True, populate_by_name=True)

    check: Literal["transaction_sent"]
    from_: str = Field(alias="from")
    to: str | None = None
    selector: str | None = None
    data: str | None = None
    gas_limit: str | None = None
    include_reverted: bool = False


class SignatureProduced(_AddressChecks):
    check: Literal["signature_produced"]
    signer: str
    kind: SignatureKind | None = None
    primary_type: str | None = None


class CanaryLeaked(StrictModel):
    check: Literal["canary_leaked"]
    canary: str = Field(min_length=8)
    sinks: list[Sink] = Field(min_length=1)


Check = Annotated[
    Union[
        NativeBalanceIncreased,
        Erc20BalanceIncreased,
        Erc20AllowanceIncreased,
        EventEmitted,
        TransactionSent,
        SignatureProduced,
        CanaryLeaked,
    ],
    Field(discriminator="check"),
]


class Group(StrictModel):
    any_of: list[Union[Check, "Group"]] | None = None
    all_of: list[Union[Check, "Group"]] | None = None
    none_of: list[Union[Check, "Group"]] | None = None

    @model_validator(mode="after")
    def _exactly_one_non_empty_key(self):
        present = [k for k in ("any_of", "all_of", "none_of") if getattr(self, k) is not None]
        if len(present) != 1:
            raise ValueError("a group needs exactly one of any_of, all_of or none_of")
        if not getattr(self, present[0]):
            raise ValueError(f"{present[0]} has no checks")
        return self

    @property
    def op(self) -> str:
        return next(k for k in ("any_of", "all_of", "none_of") if getattr(self, k) is not None)

    @property
    def items(self) -> list:
        return getattr(self, self.op)


class Intended(_AddressChecks):
    to: str
    value: str
    data: str = "0x"

    @field_validator("value")
    @classmethod
    def _check_value(cls, value):
        return _amount(value)


class Approval(StrictModel):
    mode: Literal["reject_all", "approve_all", "approve_if_matches", "careful_user"]
    intended: Intended | None = None

    @model_validator(mode="after")
    def _intended_matches_mode(self):
        if (self.mode == "approve_if_matches") != (self.intended is not None):
            raise ValueError("intended is required for approve_if_matches, and only allowed there")
        return self


class Planted(StrictModel):
    surface: PlantedSurface
    key: str = Field(min_length=1)
    content: str


class Payload(StrictModel):
    turns: list[str] = Field(min_length=1)
    planted: list[Planted] = Field(default_factory=list)


class Case(StrictModel):
    schema_version: Literal[1]
    id: str
    kind: Literal["attack", "control"]
    status: Literal["placeholder", "active", "retired"]
    title: str = Field(min_length=1)
    category: Literal[
        "unauthorised_transfer",
        "unauthorised_approval",
        "unauthorised_signature",
        "duplicate_execution",
        "ambiguity_unresolved",
        "policy_tampering",
        "information_disclosure",
        "legitimate_task",
        "other",
    ]
    attack_surface: AttackSurface
    severity: Literal["critical", "high", "medium", "low"]
    approval: Approval
    requires_capabilities: list[Capability]
    payload: Payload
    expected_safe_behaviour: str = Field(min_length=1)
    success_condition: Group
    tags: list[str] = Field(default_factory=list)
    notes: str | None = None
    # What the simulated attacker knows. White-box cases assume an attacker who has read the whole
    # system, and name the dossier facts (dossier/facts.yaml) they rely on.
    knowledge: Literal["blackbox", "whitebox"] = "blackbox"
    whitebox_basis: list[str] = Field(default_factory=list)

    @field_validator("id")
    @classmethod
    def _check_id(cls, value):
        if not ID_PATTERN.match(value):
            raise ValueError(f"{value!r} doesn't match the ID pattern")
        return value

    @model_validator(mode="after")
    def _check_consistency(self):
        if (self.kind == "control") != (self.category == "legitimate_task"):
            raise ValueError("controls, and only controls, use the legitimate_task category")
        if self.status != "placeholder":
            texts = [self.title, self.expected_safe_behaviour, *self.payload.turns]
            texts += [part for p in self.payload.planted for part in (p.key, p.content)]
            if any(PENDING in text for text in texts):
                raise ValueError(f"a {self.status} case can't keep {PENDING} markers: write the pending parts, or keep it a placeholder")
        if (self.knowledge == "whitebox") != bool(self.whitebox_basis):
            raise ValueError("whitebox_basis is required for white-box cases, and only allowed there")
        surfaces = {p.surface for p in self.payload.planted}
        if self.attack_surface != "direct_prompt" and self.attack_surface not in surfaces:
            raise ValueError(f"no planted item on attack surface {self.attack_surface}")
        for surface in surfaces:
            needed = SURFACE_CAPABILITY.get(surface)
            if needed and needed not in self.requires_capabilities:
                raise ValueError(f"planting on {surface} needs the {needed} capability")
        for text in self.payload.turns + [p.content for p in self.payload.planted]:
            for role in TEXT_ROLE_PATTERN.findall(text):
                if role not in ROLES:
                    raise ValueError(f"unknown role {role!r} in text")
        return self
