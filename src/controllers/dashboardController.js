const FinancialRecord = require("../models/FinancialRecord");
const User = require("../models/User");
const mongoose = require("mongoose");

const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const getRecordAnalytics = async (match) => {
  const [result] = await FinancialRecord.aggregate([
    { $match: match },
    { $sort: { createdAt: -1 } },
    {
      $facet: {
        totals: [
          {
            $group: {
              _id: null,
              totalIncome: {
                $sum: {
                  $cond: [{ $eq: ["$type", "income"] }, "$amount", 0]
                }
              },
              totalExpense: {
                $sum: {
                  $cond: [{ $eq: ["$type", "expense"] }, "$amount", 0]
                }
              },
              recordCount: { $sum: 1 }
            }
          }
        ],
        categories: [
          {
            $group: {
              _id: "$category",
              income: {
                $sum: {
                  $cond: [{ $eq: ["$type", "income"] }, "$amount", 0]
                }
              },
              expense: {
                $sum: {
                  $cond: [{ $eq: ["$type", "expense"] }, "$amount", 0]
                }
              },
              total: { $sum: "$amount" }
            }
          },
          {
            $project: {
              _id: 0,
              category: "$_id",
              income: 1,
              expense: 1,
              total: 1
            }
          },
          { $sort: { total: -1, category: 1 } }
        ],
        monthly: [
          {
            $group: {
              _id: {
                $dateToString: {
                  format: "%Y-%m",
                  date: "$date",
                  timezone: timeZone
                }
              },
              income: {
                $sum: {
                  $cond: [{ $eq: ["$type", "income"] }, "$amount", 0]
                }
              },
              expense: {
                $sum: {
                  $cond: [{ $eq: ["$type", "expense"] }, "$amount", 0]
                }
              }
            }
          },
          {
            $project: {
              _id: 0,
              month: "$_id",
              income: 1,
              expense: 1
            }
          },
          { $sort: { month: 1 } }
        ],
        recentActivity: [{ $limit: 5 }],
        highestIncome: [
          { $match: { type: "income" } },
          { $sort: { amount: -1, createdAt: -1 } },
          { $limit: 1 }
        ],
        highestExpense: [
          { $match: { type: "expense" } },
          { $sort: { amount: -1, createdAt: -1 } },
          { $limit: 1 }
        ]
      }
    }
  ]);

  const totals = result.totals[0] || {
    totalIncome: 0,
    totalExpense: 0,
    recordCount: 0
  };
  const categoryBreakdown = result.categories;

  return {
    totalIncome: totals.totalIncome,
    totalExpense: totals.totalExpense,
    recordCount: totals.recordCount,
    categoryBreakdown,
    monthlyTrends: result.monthly,
    recentActivity: result.recentActivity,
    highestIncome: result.highestIncome[0] || null,
    highestExpense: result.highestExpense[0] || null,
    topCategory: categoryBreakdown[0] || null
  };
};

const populateAnalyticsRecords = async (analytics) => {
  const records = [
    ...analytics.recentActivity,
    analytics.highestIncome,
    analytics.highestExpense
  ].filter(Boolean);

  await FinancialRecord.populate(records, {
    path: "createdBy",
    select: "name email"
  });
};

const getSummary = async (req, res) => {
  try {
    const match = req.user.role === "viewer"
      ? { createdBy: req.user._id }
      : {};
    const analytics = await getRecordAnalytics(match);

    res.json({
      summary: {
        totalIncome: analytics.totalIncome,
        totalExpense: analytics.totalExpense,
        balance: analytics.totalIncome - analytics.totalExpense,
        recordCount: analytics.recordCount
      },
      categoryBreakdown: analytics.categoryBreakdown,
      monthlyTrends: analytics.monthlyTrends,
      recent: analytics.recentActivity,
      insights: {
        highestIncome: analytics.highestIncome,
        highestExpense: analytics.highestExpense,
        topCategory: analytics.topCategory
      }
    });
  } catch (error) {
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const getOverview = async (req, res) => {
  try {
    const [totalUsers, analytics] = await Promise.all([
      User.countDocuments(),
      getRecordAnalytics({})
    ]);
    await populateAnalyticsRecords(analytics);

    res.json({
      summary: {
        totalUsers,
        totalRecords: analytics.recordCount,
        totalIncome: analytics.totalIncome,
        totalExpense: analytics.totalExpense,
        netBalance: analytics.totalIncome - analytics.totalExpense
      },
      categoryBreakdown: analytics.categoryBreakdown,
      monthlyTrends: analytics.monthlyTrends,
      recentActivity: analytics.recentActivity,
      insights: {
        highestIncome: analytics.highestIncome,
        highestExpense: analytics.highestExpense,
        topCategory: analytics.topCategory
      }
    });
  } catch (error) {
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const getUsersOverview = async (req, res) => {
  try {
    const overview = await User.aggregate([
      { $project: { name: 1, email: 1 } },
      {
        $lookup: {
          from: FinancialRecord.collection.name,
          localField: "_id",
          foreignField: "createdBy",
          pipeline: [
            {
              $group: {
                _id: null,
                totalIncome: {
                  $sum: {
                    $cond: [{ $eq: ["$type", "income"] }, "$amount", 0]
                  }
                },
                totalExpense: {
                  $sum: {
                    $cond: [{ $eq: ["$type", "expense"] }, "$amount", 0]
                  }
                },
                recordCount: { $sum: 1 }
              }
            }
          ],
          as: "recordStats"
        }
      },
      {
        $set: {
          recordStats: {
            $ifNull: [
              { $arrayElemAt: ["$recordStats", 0] },
              { totalIncome: 0, totalExpense: 0, recordCount: 0 }
            ]
          }
        }
      },
      {
        $project: {
          _id: 0,
          userId: "$_id",
          name: 1,
          email: 1,
          totalIncome: "$recordStats.totalIncome",
          totalExpense: "$recordStats.totalExpense",
          balance: {
            $subtract: [
              "$recordStats.totalIncome",
              "$recordStats.totalExpense"
            ]
          },
          recordCount: "$recordStats.recordCount"
        }
      }
    ]);

    res.json(overview);
  } catch (error) {
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const getUserDashboardById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }

    const user = await User.findById(id).select("name email role");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const analytics = await getRecordAnalytics({ createdBy: user._id });

    res.json({
      user: {
        userId: user._id,
        name: user.name,
        email: user.email,
        role: user.role
      },
      summary: {
        totalIncome: analytics.totalIncome,
        totalExpense: analytics.totalExpense,
        balance: analytics.totalIncome - analytics.totalExpense,
        recordCount: analytics.recordCount
      },
      categoryBreakdown: analytics.categoryBreakdown,
      monthlyTrends: analytics.monthlyTrends,
      recentActivity: analytics.recentActivity,
      insights: {
        highestIncome: analytics.highestIncome,
        highestExpense: analytics.highestExpense,
        topCategory: analytics.topCategory
      }
    });
  } catch (error) {
    res.status(500).json({ message: "Internal Server Error" });
  }
};

module.exports = {
  getSummary,
  getOverview,
  getUsersOverview,
  getUserDashboardById
};
