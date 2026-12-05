// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Minimal ETH / USD price feed with Chainlink's AggregatorV3Interface read functions, for local Anvil
/// tests and demos only. Not audited; never deploy to a public network.
/// ANYONE can change the price with updateAnswer: that is on purpose, so local tests can move or age it.
contract MockV3Aggregator {
    uint8 public immutable decimals;
    string public description;
    uint256 public constant version = 4;

    uint80 public latestRound;
    int256 public latestAnswer;
    uint256 public latestTimestamp;

    event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt);

    constructor(uint8 decimals_, string memory description_, int256 initialAnswer) {
        decimals = decimals_;
        description = description_;
        updateAnswer(initialAnswer);
    }

    /// Sets a new price, as a new round updated now.
    function updateAnswer(int256 answer) public {
        updateRoundData(latestRound + 1, answer, block.timestamp);
    }

    /// Sets a new round with any update time (to test a stale price).
    function updateRoundData(uint80 roundId, int256 answer, uint256 updatedAt) public {
        latestRound = roundId;
        latestAnswer = answer;
        latestTimestamp = updatedAt;
        emit AnswerUpdated(answer, roundId, updatedAt);
    }

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        return (latestRound, latestAnswer, latestTimestamp, latestTimestamp, latestRound);
    }
}
